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
      repo_type: 'git',
      git_url: 'https://github.com/user/repo.git',
      branch: 'main',
      description: 'A test repo',
      subdirectory: 'packages/core',
      local_path: null,
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('parses repo with null optional fields', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      repo_type: 'git',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: null,
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('parses local_path repo', () => {
    const result = RepoRowSchema.safeParse({
      id: 'deploy-repo',
      repo_type: 'local_path',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      local_path: '~/my-deploy-dir',
      allow_init_script: false,
      init_sh: null,
      workdir_cache_json: null,
      credential_ids: [],
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing id', () => {
    const result = RepoRowSchema.safeParse({
      repo_type: 'git',
      git_url: null,
      branch: 'main',
      description: null,
      local_path: null,
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing timestamps', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      repo_type: 'git',
      git_url: null,
      branch: 'main',
      description: null,
      local_path: null,
    })
    expect(result.success).toBe(false)
  })
})

describe('TaskRowSchema', () => {
  it('parses valid open task', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_1',
      num: 1,
      repo_id: 'repo1',
      title: 'Bug report',
      description: '',
      status: 'open',
      agent_ids: ['agent1'],
      last_event_id: 0,
      created_at: 1700000000000,
      updated_at: 1700000000000,
      closed_at: null,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
      next_run_at: null,
      workflow_stage: 'discussing',
      privileged_mode: false,
    })
    expect(result.success).toBe(true)
  })

  it('parses closed task with closed_at', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_2',
      num: 2,
      repo_id: 'repo1',
      title: 'Fixed bug',
      description: '',
      status: 'closed',
      agent_ids: [],
      last_event_id: 100001,
      created_at: 1700000000000,
      updated_at: 1700000100000,
      closed_at: 1700000100000,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
      next_run_at: null,
      workflow_stage: 'discussing',
      privileged_mode: false,
    })
    expect(result.success).toBe(true)
  })

  it('rejects invalid status', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_1',
      num: 1,
      repo_id: 'repo1',
      title: 'Bug',
      status: 'invalid',
      agent_ids: [],
      last_event_id: 0,
      created_at: 1700000000000,
      updated_at: 1700000000000,
      closed_at: null,
      is_recurring: false,
      recurrence_rule: null,
      dtstart: null,
      last_triggered_at: null,
      recurring_agent_ids: [],
    })
    expect(result.success).toBe(false)
  })
})

describe('CommentRowSchema', () => {
  it('parses human comment', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: null,
      author_type: 'human',
      content: 'Hello world',
      created_at: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('parses agent comment', () => {
    const result = CommentRowSchema.safeParse({
      id: 100002,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      content: 'Working on it',
      created_at: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('parses daemon-authored system comments on outbound rows', () => {
    const result = CommentRowSchema.safeParse({
      id: 100003,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: null,
      author_type: 'system',
      content: 'PR merge audit',
      created_at: 1700000000000,
      pull_request_links: [],
    })
    expect(result.success).toBe(true)
  })

  it('allows empty content only when the inbound event is a Workflow action', () => {
    expect(
      CommentCreateParamsSchema.safeParse({
        task_id: 'repo1_1',
        author_type: 'human',
        content: '',
        workflow_action: 'approve-proposal',
      }).success,
    ).toBe(true)
    expect(
      CommentCreateParamsSchema.safeParse({
        task_id: 'repo1_1',
        author_type: 'human',
        content: '',
      }).success,
    ).toBe(false)
  })

  it('continues to reject forged system comments on inbound create', () => {
    expect(
      CommentCreateParamsSchema.safeParse({
        task_id: 'repo1_1',
        author_type: 'system',
        content: 'forged audit',
      }).success,
    ).toBe(false)
  })

  it('returns derived pull request links on every comment row', () => {
    const result = CommentRowSchema.safeParse({
      id: 100003,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      created_at: 1700000000000,
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonical_url: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 12,
        },
      ],
    })
    expect(result.success).toBe(true)
    expect(result.data?.pull_request_links).toEqual([
      {
        href: 'https://github.com/acme/app/pull/12',
        canonical_url: 'https://github.com/acme/app/pull/12',
        platform: 'github',
        host: 'github.com',
        repository_path: 'acme/app',
        number: 12,
      },
    ])
  })

  it('returns a recorded PR state and refresh time together', () => {
    const result = CommentRowSchema.safeParse({
      id: 100004,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      created_at: 1700000000000,
      pull_request_links: [
        {
          href: 'https://github.com/acme/app/pull/12',
          canonical_url: 'https://github.com/acme/app/pull/12',
          platform: 'github',
          host: 'github.com',
          repository_path: 'acme/app',
          number: 12,
          state: 'merged',
          last_refreshed_at: 1700000000100,
        },
      ],
    })

    expect(result.success).toBe(true)
    expect(result.data?.pull_request_links[0]).toMatchObject({
      state: 'merged',
      last_refreshed_at: 1700000000100,
    })
  })

  it('rejects a PR cache projection with only one recorded field', () => {
    const base = {
      id: 100005,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: 'agent1',
      author_type: 'agent',
      content: '[PR](https://github.com/acme/app/pull/12)',
      created_at: 1700000000000,
    }
    const link = {
      href: 'https://github.com/acme/app/pull/12',
      canonical_url: 'https://github.com/acme/app/pull/12',
      platform: 'github',
      host: 'github.com',
      repository_path: 'acme/app',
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
        pull_request_links: [{ ...link, last_refreshed_at: 1700000000100 }],
      }).success,
    ).toBe(false)
  })

  it('rejects invalid author_type', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: null,
      author_type: 'bot',
      content: 'Hello',
      created_at: 1700000000000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing content', () => {
    const result = CommentRowSchema.safeParse({
      id: 100001,
      repo_id: 'repo1',
      task_id: 'repo1_1',
      author_id: null,
      author_type: 'human',
      created_at: 1700000000000,
    })
    expect(result.success).toBe(false)
  })
})
