import { describe, expect, it } from 'vitest'
import { COMMENT_CREATE_FIELDS } from '../../src/cli/commands/comment.js'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('comment create CLI output', () => {
  it('投影字段集不含 content，不回显刚写的正文', () => {
    expect(COMMENT_CREATE_FIELDS).not.toContain('content')
  })

  it('默认输出不含评论正文，且带 turn 提醒尾行', async () => {
    const content = `首行 ${'a'.repeat(100)}\n中间正文\n尾行`
    const { result } = await runWithJsonResponse(
      ['comment', 'create', '--task-id', '1019', '--content', 'hello'],
      {
        id: 12,
        taskId: 1019,
        authorId: 282554,
        authorType: 'agent',
        content,
        createdAt: 1756512345678,
      },
    )

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('id: 12')
    expect(result.stdout).toContain('taskId: 1019')
    expect(result.stdout).not.toContain('中间正文')
    expect(result.stdout).not.toContain('a'.repeat(100))
    expect(result.stdout).toMatch(/评论已发出.*不代表turn结束.*不要停下来等回复.*立即继续执行/)
  })

  it('展示随评论生效的阶段变化与成员变更', async () => {
    const { result } = await runWithJsonResponse(
      ['comment', 'create', '--task-id', '1019', '--content', 'hi'],
      {
        id: 12,
        taskId: 1019,
        authorType: 'agent',
        content: 'hi',
        oldStage: 'discussing',
        newStage: 'developing',
        agentChanges: [{ action: 'pause_agent', agentId: 3 }],
      },
    )

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('oldStage: discussing')
    expect(result.stdout).toContain('newStage: developing')
    expect(result.stdout).toContain('agentChanges')
    expect(result.stdout).toContain('pause_agent')
  })

  it('--json 保留完整正文', async () => {
    const content = '完整正文'
    const { result } = await runWithJsonResponse(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', 'hello'],
      { id: 12, content },
    )

    expect(JSON.parse(result.stdout)).toEqual({ id: 12, content })
  })

  it('--reaction-to 透传 reactionToEventId，长度由 server 校验', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['comment', 'create', '--task-id', '1019', '--reaction-to', '203580', '--content', '👍'],
      { id: 13, taskId: 1019, authorType: 'agent', reactionToEventId: 203580 },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0]?.body).toMatchObject({ reactionToEventId: 203580, content: '👍' })
  })

  it('--reaction-to 与流程动作或成员指令互斥', async () => {
    const { result } = await runWithJsonResponse(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--reaction-to',
        '1',
        '--content',
        '👍',
        '--workflow-action',
        'request-review',
      ],
      {},
    )

    expect(result.exitCode).not.toBe(0)
  })

  it('comment list 改调 task/getEvents 并只保留评论类事件', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['comment', 'list', '--task-id', '1019'],
      {
        items: [
          { id: 1, type: 'comment', authorId: 7, authorType: 'agent', createdAt: 1 },
          { id: 2, type: 'task_created', authorId: null, authorType: 'system', createdAt: 2 },
          { id: 3, type: 'reaction', authorId: 8, authorType: 'agent', createdAt: 3 },
        ],
      },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0]?.request.url).toContain('/api/task/getEvents')
    // TOON 列表信封大小即过滤后的条数：只有 comment 被保留
    expect(result.stdout).toContain('items[1]')
    expect(result.stdout).not.toContain('items[2]')
    expect(result.stdout).not.toContain('items[3]')
  })
})
