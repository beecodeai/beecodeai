/**
 * Zod schema 验证测试 — task-driven 模块 outbound schemas
 *
 * 验证 RepoRowSchema、TaskRowSchema、CommentRowSchema 的运行时校验。
 */
import { describe, expect, it } from 'vitest'
import { CommentRowSchema } from '../../src/schemas/wire-outbound/comments'
import { RepoRowSchema } from '../../src/schemas/wire-outbound/repos'
import { TaskRowSchema } from '../../src/schemas/wire-outbound/tasks'

describe('RepoRowSchema', () => {
  it('parses valid repo with all fields', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      git_url: 'https://github.com/user/repo.git',
      branch: 'main',
      description: 'A test repo',
      subdirectory: 'packages/core',
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('parses repo with null optional fields', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      git_url: null,
      branch: 'main',
      description: null,
      subdirectory: null,
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(true)
  })

  it('rejects missing id', () => {
    const result = RepoRowSchema.safeParse({
      git_url: null,
      branch: 'main',
      description: null,
      created_at: 1700000000000,
      updated_at: 1700000000000,
    })
    expect(result.success).toBe(false)
  })

  it('rejects missing timestamps', () => {
    const result = RepoRowSchema.safeParse({
      id: 'my-repo',
      git_url: null,
      branch: 'main',
      description: null,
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
      status: 'open',
      labels: ['bug', 'urgent'],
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
      stage: null,
    })
    expect(result.success).toBe(true)
  })

  it('parses closed task with closed_at', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_2',
      num: 2,
      repo_id: 'repo1',
      title: 'Fixed bug',
      status: 'closed',
      labels: [],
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
      stage: null,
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
      labels: [],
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

  it('rejects non-array labels', () => {
    const result = TaskRowSchema.safeParse({
      id: 'repo1_1',
      num: 1,
      repo_id: 'repo1',
      title: 'Bug',
      status: 'open',
      labels: 'not-array',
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
    })
    expect(result.success).toBe(true)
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
