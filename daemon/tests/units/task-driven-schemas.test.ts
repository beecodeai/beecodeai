/**
 * Zod schema 验证测试 — task-driven 模块 outbound schemas
 *
 * 验证 RepoRowSchema、TaskRowSchema、CommentRowSchema 的运行时校验。
 */
import { describe, expect, it } from 'vitest'
import { CommentCreateParamsSchema } from '../../src/schemas/wire-inbound/comment'
import { RepoCreateParamsSchema, RepoUpdateParamsSchema } from '../../src/schemas/wire-inbound/repo'
import { CommentRowSchema } from '../../src/schemas/wire-outbound/comments'
import { RepoRowSchema } from '../../src/schemas/wire-outbound/repos'
import { TaskRowSchema } from '../../src/schemas/wire-outbound/tasks'

describe('SubdirectoryFieldSchema (via create/update)', () => {
  const validBase = { id: 'test' }

  describe('normalize', () => {
    it('undefined → pass through (create defaults to null, update skips)', () => {
      const r = RepoCreateParamsSchema.safeParse(validBase)
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBeUndefined()
    })

    it('null → explicit clear', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: null })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBeNull()
    })

    it('"" → normalize to null', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: '' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBeNull()
    })

    it('"  " → normalize to null', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: '  ' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBeNull()
    })

    it('" daemon " → trim to "daemon"', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: ' daemon ' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBe('daemon')
    })

    it('"daemon" → keep as-is', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: 'daemon' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBe('daemon')
    })

    it('"null" string → kept as literal string, not special-cased', () => {
      const r = RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: 'null' })
      expect(r.success).toBe(true)
      if (r.success) expect(r.data.subdirectory).toBe('null')
    })
  })

  describe('type safety — reject non-string', () => {
    it('number', () => {
      expect(RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: 123 }).success).toBe(
        false,
      )
    })

    it('object', () => {
      expect(RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: {} }).success).toBe(
        false,
      )
    })

    it('array', () => {
      expect(RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: ['x'] }).success).toBe(
        false,
      )
    })

    it('boolean', () => {
      expect(RepoUpdateParamsSchema.safeParse({ ...validBase, subdirectory: true }).success).toBe(
        false,
      )
    })
  })
})

describe('RepoRowSchema', () => {
  it('parses valid repo with all fields', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      repoType: 'git',
      gitUrl: 'https://github.com/user/repo.git',
      branch: 'main',
      description: 'A test repo',
      subdirectory: 'packages/core',
      localPath: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('parses repo with null optional fields', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      repoType: 'git',
      gitUrl: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      localPath: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('parses localPath repo', () => {
    const result = RepoRowSchema.safeParse({
      id: 'deploy-repo',
      repoType: 'local_path',
      gitUrl: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      localPath: '~/my-deploy-dir',
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
      credentialIds: [],
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing id', () => {
    const result = RepoRowSchema.safeParse({
      repoType: 'git',
      gitUrl: null,
      branch: 'main',
      description: null,
      localPath: null,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing timestamps', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      repoType: 'git',
      gitUrl: null,
      branch: 'main',
      description: null,
      localPath: null,
    })
    expect(result.success).toBe(false)
  })
})

describe('TaskRowSchema', () => {
  it('parses valid open task', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_1',
      num: 1,
      repoId: 'repo1',
      title: 'Bug report',
      description: '',
      status: 'open',
      agentIds: ['agent1'],
      lastEventId: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      closedAt: null,
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      lastTriggeredAt: null,
      recurringAgentIds: [],
      nextRunAt: null,
      workflowStage: 'discussing',
      privilegedMode: false,
    })
    expect(result.success).toBe(true)
  })

  it('parses closed task with closedAt', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_2',
      num: 2,
      repoId: 'repo1',
      title: 'Fixed bug',
      description: '',
      status: 'closed',
      agentIds: [],
      lastEventId: 100001,
      createdAt: 1700000000000,
      updatedAt: 1700000100000,
      closedAt: 1700000100000,
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      lastTriggeredAt: null,
      recurringAgentIds: [],
      nextRunAt: null,
      workflowStage: 'discussing',
      privilegedMode: false,
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid status', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_1',
      num: 1,
      repoId: 'repo1',
      title: 'Bug',
      status: 'invalid',
      agentIds: [],
      lastEventId: 0,
      createdAt: 1700000000000,
      updatedAt: 1700000000000,
      closedAt: null,
      isRecurring: false,
      recurrenceRule: null,
      dtstart: null,
      lastTriggeredAt: null,
      recurringAgentIds: [],
    })
    expect(result.success).toBe(false)
  })
})

describe('CommentRowSchema', () => {
  it('parses human comment', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: null,
      authorType: 'human',
      content: 'Hello world',
      createdAt: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('parses agent comment', () => {
    const result = CommentRowSchema.safeParse({
      id: 100002,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: 'agent1',
      authorType: 'agent',
      content: 'Working on it',
      createdAt: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('parses daemon-authored system comments on outbound rows', () => {
    const result = CommentRowSchema.safeParse({
      id: 100003,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: null,
      authorType: 'system',
      content: 'PR merge audit',
      createdAt: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('allows empty content only when the inbound event is a Workflow action', () => {
    expect(
      CommentCreateParamsSchema.safeParse({
        taskId: 'repo1_1',
        authorType: 'human',
        content: '',
        workflow_action: 'approve-proposal',
      }).success,
    ).toBe(true)
    expect(
      CommentCreateParamsSchema.safeParse({
        taskId: 'repo1_1',
        authorType: 'human',
        content: '',
      }).success,
    ).toBe(false)
  })

  it('continues to reject forged system comments on inbound create', () => {
    expect(
      CommentCreateParamsSchema.safeParse({
        taskId: 'repo1_1',
        authorType: 'system',
        content: 'forged audit',
      }).success,
    ).toBe(false)
  })

  it('returns derived pull request links on every comment row', () => {
    const result = CommentRowSchema.safeParse({
      id: 100003,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: 'agent1',
      authorType: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      createdAt: 1700000000000,
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonicalUrl: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 12,
        },
      ],
    })
    expect(result.success).toBe(true)
    expect(result.data?.pull_request_links).toEqual([
      {
        href: 'https://github.com/acme/app/pull/12',
        canonicalUrl: 'https://github.com/acme/app/pull/12',
        platform: 'github',
        host: 'github.com',
        repositoryPath: 'acme/app',
        number: 12,
      },
    ])
  })

  it('returns a recorded PR state and refresh time together', () => {
    const result = CommentRowSchema.safeParse({
      id: 100004,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: 'agent1',
      authorType: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      createdAt: 1700000000000,
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonicalUrl: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repositoryPath: 'acme/app',
          number: 12,
          state: 'merged',
          lastRefreshedAt: 1700000000100,
        },
      ],
    })

    expect(result.success).toBe(true)
    expect(result.data?.pull_request_links[0]).toMatchObject({
      state: 'merged',
      lastRefreshedAt: 1700000000100,
    })
  })

  it('rejects a PR cache projection with only one recorded field', () => {
    const base = {
      id: 100005,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: 'agent1',
      authorType: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      createdAt: 1700000000000,
    }
    const link = {
      href: 'https://github.com/acme/app/pull/12',
      canonicalUrl: 'https://github.com/acme/app/pull/12',
      platform: 'github',
      host: 'github.com',
      repositoryPath: 'acme/app',
      number: 12,
    }

    expect(
      CommentRowSchema.safeParse({
        ...base,
        pull_request_links: [{ ...link, state: 'open' }],
      }).success,
    ).toBe(false)
    expect(
      CommentRowSchema.safeParse({
        ...base,
        pull_request_links: [{ ...link, lastRefreshedAt: 1700000000100 }],
      }).success,
    ).toBe(false)
  })

  it('rejects invalid authorType', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: null,
      authorType: 'bot',
      content: 'Hello',
      createdAt: 1700000000000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing content', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repoId: 'repo1',
      taskId: 'repo1_1',
      authorId: null,
      authorType: 'human',
      createdAt: 1700000000000,
    })
    expect(result.success).toBe(false)
  })
})
