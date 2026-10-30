import { describe, expect, it } from 'vitest'
import {
  formatCredentialAvailableContext,
  formatReferencedRepoContext,
} from '../../src/services/event-delivery-context'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'
import { formatBatch } from '../../src/services/event-formatter'

const availableCredential = (credentialId: number, name: string): string =>
  formatCredentialAvailableContext({
    credentialId,
    scope: 'repo',
    source: 'auto',
    name,
    description: '',
    instructions: '',
    envKeys: [],
    files: [],
  })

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

  it('renders an on-demand git reference with the repo use command instead of a path', () => {
    const prompt = formatReferencedRepoContext({
      repo: {
        id: 23,
        gitUrl: 'https://example.test/owner/reference.git',
        branch: 'main',
        description: 'Shared API schemas',
      },
    })

    expect(prompt).toContain('<referenced-repo id="23">')
    expect(prompt).not.toContain('<path>')
    expect(prompt).toContain('<git-url>https://example.test/owner/reference.git</git-url>')
    expect(prompt).toContain('Shared API schemas')
    expect(prompt).toContain('只读引用')
    expect(prompt).toContain('beecodeai repo use --id 23')
  })

  it('renders a local_path reference with its readable path', () => {
    const prompt = formatReferencedRepoContext({
      repo: { id: 24, gitUrl: null, branch: null, description: null },
      path: '/data/shared-sdk',
    })

    expect(prompt).toContain('<path>/data/shared-sdk</path>')
    expect(prompt).toContain('使用 Read 工具')
    expect(prompt).not.toContain('repo use')
  })

  it('adds explicitly mentioned context after its event', () => {
    const credential = availableCredential(14, 'staging')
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
          authorType: 'user',
          authorTaskId: null,
          createdAt: 1,
          type: 'comment',
          content: '[credential](mention://credential/14) [repo](mention://repo/23)',
        },
      ],
      7,
      false,
      { credentials: new Map([[14, credential]]), referencedRepos: new Map([[23, repo]]) },
    )

    expect(prompt).toContain('<credential id="14"')
    expect(prompt).toContain('<referenced-repo id="23">')
  })

  it('adds a mentioned repository associated credentials after the same event', () => {
    const credential = availableCredential(15, 'repo token')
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
          authorType: 'user',
          authorTaskId: null,
          createdAt: 1,
          type: 'comment',
          content: '[repo](mention://repo/23) [cred](mention://credential/15)',
        },
      ],
      7,
      false,
      {
        credentials: new Map([[15, credential]]),
        referencedRepos: new Map([[23, repo]]),
      },
    )

    expect(prompt.indexOf('<credential id="15"')).toBeGreaterThan(-1)
    expect(prompt.indexOf('<credential id="15"')).toBeLessThan(
      prompt.indexOf('<referenced-repo id="23">'),
    )
  })

  it('renders all session credentials in one initial-prompt block', () => {
    const taskCredential = availableCredential(14, 'task credential')
    const repoCredential = availableCredential(15, 'repo credential')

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
        name: 'example-repo',
        repoType: 'git',
        gitUrl: null,
        branch: 'main',
        description: null,
        subdirectory: null,
        localPath: null,
      },
      team: { id: 1, name: 'example-team', description: null },
      credentialIds: [14, 15],
      deliveryContext: {
        agentIds: [529838],
        credentials: new Map([
          [14, taskCredential],
          [15, repoCredential],
        ]),
        referencedRepos: new Map(),
      },
    })

    expect(prompt).toContain(
      '<credentials>\n' + taskCredential + '\n' + repoCredential + '\n</credentials>',
    )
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
