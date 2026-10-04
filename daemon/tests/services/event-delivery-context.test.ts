import { describe, expect, it } from 'vitest'
import {
  formatCredentialAvailableContext,
  formatCredentialContext,
  formatReferencedRepoContext,
} from '../../src/services/event-delivery-context'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'
import { formatBatch } from '../../src/services/event-formatter'

describe('event delivery context', () => {
  it('describes an empty referenced repository without inventing a readable path', () => {
    const prompt = formatReferencedRepoContext({
      repo: { id: 29, gitUrl: null, branch: null, description: 'Temporary workspace' },
      instructions: '此代码库没有可物化的代码来源，仅作为任务背景参考。',
    })

    expect(prompt).not.toContain('<path>')
    expect(prompt).toContain('<description><![CDATA[Temporary workspace]]></description>')
    expect(prompt).toContain('没有可物化的代码来源')
    expect(prompt).not.toContain('使用 Read 工具')
  })

  it('renders public credential metadata with its session materialization paths', () => {
    const prompt = formatCredentialContext({
      credential: {
        credentialId: 14,
        name: 'staging database',
        instructions: 'Use only for local verification.',
        envKeys: ['DATABASE_URL'],
        files: [{ name: 'ca.pem' }],
      },
      root: '/daemon/session-materializations',
      sessionId: 77,
    })

    expect(prompt).toContain('<credential id="14" name="staging database">')
    expect(prompt).toContain('Use only for local verification.')
    expect(prompt).toContain('<env-vars>DATABASE_URL</env-vars>')
    expect(prompt).toContain(
      '<env-file>/daemon/session-materializations/77/14/credential.env</env-file>',
    )
    expect(prompt).toContain(
      'name="ca.pem" path="/daemon/session-materializations/77/14/files/ca.pem"',
    )
    expect(prompt).not.toContain('postgres://')
  })

  it('renders a materialized referenced repository as a read-only path', () => {
    const prompt = formatReferencedRepoContext({
      repo: {
        id: 23,
        gitUrl: 'https://example.test/owner/reference.git',
        branch: 'main',
        description: 'Shared API schemas',
      },
      path: '/daemon/tasks/9/referenced-repos/23',
    })

    expect(prompt).toContain('<referenced-repo id="23">')
    expect(prompt).toContain('<path>/daemon/tasks/9/referenced-repos/23</path>')
    expect(prompt).toContain('<git-url>https://example.test/owner/reference.git</git-url>')
    expect(prompt).toContain('Shared API schemas')
    expect(prompt).toContain('只读引用')
  })

  it('adds explicitly mentioned context after its event', () => {
    const credential = formatCredentialContext({
      credential: { credentialId: 14, name: 'staging', instructions: '', envKeys: [], files: [] },
      root: '/materializations',
      sessionId: 77,
    })
    const repo = formatReferencedRepoContext({
      repo: { id: 23, gitUrl: null, branch: null, description: null },
      path: '/references/23',
    })
    const prompt = (formatBatch as unknown as (...args: unknown[]) => string)(
      [
        {
          id: 1,
          taskId: 9,
          authorId: null,
          authorType: 'human',
          authorTaskId: null,
          createdAt: 1,
          type: 'comment',
          content: '[credential](mention://credential/14) [repo](mention://repo/23)',
        },
      ],
      7,
      false,
      undefined,
      { credentials: new Map([[14, credential]]), referencedRepos: new Map([[23, repo]]) },
    )

    expect(prompt).toContain('<credential id="14"')
    expect(prompt).toContain('<referenced-repo id="23">')
  })

  it('adds a mentioned repository associated credentials after the same event', () => {
    const credential = formatCredentialContext({
      credential: {
        credentialId: 15,
        name: 'repo token',
        instructions: '',
        envKeys: [],
        files: [],
      },
      root: '/materializations',
      sessionId: 77,
    })
    const repo = formatReferencedRepoContext({
      repo: { id: 23, gitUrl: null, branch: null, description: null },
      path: '/references/23',
    })
    const prompt = (formatBatch as unknown as (...args: unknown[]) => string)(
      [
        {
          id: 1,
          taskId: 9,
          authorId: null,
          authorType: 'human',
          authorTaskId: null,
          createdAt: 1,
          type: 'comment',
          content: '[repo](mention://repo/23)',
        },
      ],
      7,
      false,
      undefined,
      {
        credentials: new Map([[15, credential]]),
        referencedRepos: new Map([[23, repo]]),
        repoCredentials: new Map([[23, [15]]]),
      },
    )

    expect(prompt.indexOf('<credential id="15"')).toBeGreaterThan(-1)
    expect(prompt.indexOf('<credential id="15"')).toBeLessThan(
      prompt.indexOf('<referenced-repo id="23">'),
    )
  })

  it('renders all session credentials in one initial-prompt block', () => {
    const taskCredential = formatCredentialContext({
      credential: {
        credentialId: 14,
        name: 'task credential',
        instructions: '',
        envKeys: [],
        files: [],
      },
      root: '/materializations',
      sessionId: 77,
    })
    const repoCredential = formatCredentialContext({
      credential: {
        credentialId: 15,
        name: 'repo credential',
        instructions: '',
        envKeys: [],
        files: [],
      },
      root: '/materializations',
      sessionId: 77,
    })

    const prompt = buildFirstPrompt([], 7, {
      task: {
        id: 9,
        title: 'Task',
        workflowStage: 'developing',
        privilegedMode: false,
        isRecurring: false,
        recurrenceRule: null,
        executorAgentId: 7,
        reviewerAgentId: null,
        agentIds: [7],
      },
      agent: { id: 7, name: 'example', description: '' },
      repo: {
        id: 3,
        repoType: 'git',
        gitUrl: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        localPath: null,
      },
      taskCredentialIds: [14],
      repoCredentialIds: [15],
      deliveryContext: {
        credentials: new Map([
          [14, taskCredential],
          [15, repoCredential],
        ]),
        referencedRepos: new Map(),
      },
    })

    expect(prompt).toContain(`<credentials>\n${taskCredential}\n${repoCredential}\n</credentials>`)
    expect(prompt).not.toContain('TOKEN=')
  })

  it('renders available catalog credentials with escaped metadata and no secrets or paths', () => {
    const node = formatCredentialAvailableContext({
      credentialId: 14,
      scope: 'repo',
      source: 'declared',
      name: 'a&"b<demo>',
      description: '预发库',
      instructions: '连接串在 env',
      envKeys: ['DATABASE_URL', 'PGUSER'],
      files: ['ca.pem'],
    })
    expect(node).toContain('id="14"')
    expect(node).toContain('name="a&amp;&quot;b&lt;demo&gt;"')
    expect(node).toContain('<description><![CDATA[预发库]]></description>')
    expect(node).toContain('<env-vars>DATABASE_URL, PGUSER</env-vars>')
    expect(node).toContain('<file name="ca.pem"/>')
    expect(node).toContain('credential use --id 14')
    expect(node).not.toContain('<env-file>')
    expect(node).not.toContain('credential.env')
  })
})
