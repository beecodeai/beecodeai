import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMENT_CREATE_FIELDS } from '../../src/cli/commands/comment.js'
import { runWithJsonResponse, runWithRoutedResponses } from './run-cli-test-helpers'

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

  it('省略 --task-id 时 reaction 默认当前任务', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['comment', 'create', '--reaction-to', '203580', '--content', '👍'],
      { id: 14, taskId: 1019, authorType: 'agent', reactionToEventId: 203580 },
    )

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0]?.body).toMatchObject({ taskId: 1019, reactionToEventId: 203580 })
  })

  it('省略 --task-id 的普通回复仍进回复屏障', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const text = '<agent-comment id="12" author="75">peer</agent-comment>'
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--content', '我的回复'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text, count: 1, injectedCount: 0, throughEventId: 12 }
          return { id: 99 }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('你的评论未发布')
      expect(readFileSync(join(cwd, 'tmp', 'held-reply-1019.md'), 'utf8')).toBe('我的回复')
      expect(requests.some((item) => item.request.url.includes('/api/comment/create'))).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('把 --reaction-to 与流程动作一起交给 Server 判定', async () => {
    const { result, requests } = await runWithJsonResponse(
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

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].body).toMatchObject({
      reactionToEventId: 1,
      workflowAction: 'request-review',
    })
  })

  it('comment list 已移除：子命令不可执行且 help 不再列出', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['comment', 'list', '--task-id', '1019'],
      {},
    )

    expect(result.exitCode).not.toBe(0)
    expect(requests).toEqual([])

    const help = await runWithJsonResponse(['comment', '--help'], {})
    expect(help.result.exitCode).toBe(0)
    expect(help.result.stdout).not.toMatch(/\blist\b/)
  })

  it('readUnread 命中时不发布、落草稿并回显已读内容', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const text = '<agent-comment id="12" author="75">peer</agent-comment>'
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '1019', '--content', '我的回复'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text, count: 1, injectedCount: 0, throughEventId: 12 }
          return { id: 99 }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('你的评论未发布')
      expect(result.stdout).toContain('有 1 条你还没读的更新（最新 #12），正文见下。')
      expect(result.stdout).toContain(
        '读完下面的更新后，判断这条评论是否仍然成立、是否包含别人没说过的增量：',
      )
      expect(result.stdout).toContain('1. 不成立：改完再发布，或删掉草稿；')
      expect(result.stdout).toContain(
        '2. 仍然成立且有增量：改掉重复部分，只发增量信息（用 --content-file 发送）；',
      )
      expect(result.stdout).toContain('3. 仍然成立但没有增量：用 --reaction-to 轻回复。')
      expect(result.stdout).not.toContain('请先读完这些更新')
      expect(result.stdout).toContain(text)
      expect(result.stdout).toContain('held-reply-1019.md')
      expect(readFileSync(join(cwd, 'tmp', 'held-reply-1019.md'), 'utf8')).toBe('我的回复')
      expect(requests.some((item) => item.request.url.includes('/api/comment/create'))).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('steer 型命中只回短提示；--json 返回结构化结果', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result } = await runWithRoutedResponses(
        ['--json', 'comment', 'create', '--task-id', '1019', '--content', '我的回复'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text: '', count: 2, injectedCount: 1, throughEventId: 14 }
          return { id: 99 }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      const parsed = JSON.parse(result.stdout)
      expect(parsed).toMatchObject({
        status: 'held',
        count: 2,
        injectedCount: 1,
        throughEventId: 14,
        text: '',
      })
      expect(parsed.draftPath).toContain('held-reply-1019.md')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('steer 型命中回短提示，不提等待下一个 step', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '1019', '--content', '我的回复'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text: '', count: 2, injectedCount: 1, throughEventId: 14 }
          return { id: 99 }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(result.stdout).toContain('你的评论未发布')
      expect(result.stdout).toContain('有 2 条更新（最新 #14），可能已经在你的上下文里。')
      expect(result.stdout).not.toContain('也可能和这段输出一起出现')
      expect(result.stdout).toContain(
        '看到这些更新后，判断这条评论是否仍然成立、是否包含别人没说过的增量：',
      )
      expect(result.stdout).toContain('1. 不成立：改完再发布，或删掉草稿；')
      expect(result.stdout).toContain(
        '2. 仍然成立且有增量：改掉重复部分，只发增量信息（用 --content-file 发送）；',
      )
      expect(result.stdout).toContain('3. 仍然成立但没有增量：用 --reaction-to 轻回复。')
      expect(result.stdout).not.toContain('等下一个 step')
      expect(result.stdout).not.toContain('请先读后再决定是否还要发')
      expect(requests.some((item) => item.request.url.includes('/api/comment/create'))).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('readUnread 失败时不发布且报错', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '1019', '--content', '我的回复'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return new Response(
              JSON.stringify({ code: 'Unavailable', message: 'session read unread unavailable' }),
              { status: 503, headers: { 'content-type': 'application/json' } },
            )
          return { id: 99 }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(1)
      expect(result.stderr).toContain('session read unread unavailable')
      expect(requests.some((item) => item.request.url.includes('/api/comment/create'))).toBe(false)
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('用草稿成功发布后删除草稿', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      mkdirSync(join(cwd, 'tmp'), { recursive: true })
      const draft = join(cwd, 'tmp', 'held-reply-1019.md')
      writeFileSync(draft, '草稿正文')
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '1019', '--content-file', draft],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text: '', count: 0, injectedCount: 0, throughEventId: 0 }
          return { id: 99, taskId: 1019, authorType: 'agent' }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(requests.some((item) => item.request.url.includes('/api/comment/create'))).toBe(true)
      expect(() => readFileSync(draft, 'utf8')).toThrow()
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('跨任务评论不进屏障', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '2020', '--content', '跨任务'],
        () => ({ id: 99 }),
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.request.url).toContain('/api/comment/create')
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('带 workflow action 的评论不进屏障，照常发布并保留阶段推进', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result, requests } = await runWithRoutedResponses(
        [
          'comment',
          'create',
          '--task-id',
          '1019',
          '--content',
          '阶段总结',
          '--workflow-action',
          'request-review',
        ],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text: '', count: 1, injectedCount: 0, throughEventId: 12 }
          return {
            id: 99,
            taskId: 1019,
            workflowAction: 'request-review',
            oldStage: 'developing',
            newStage: 'reviewing',
          }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.request.url).toContain('/api/comment/create')
      expect(requests[0]?.body).toMatchObject({ workflowAction: 'request-review' })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('带成员变更的评论不进屏障，照常发布并保留成员指令', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'comment-barrier-'))
    try {
      const { result, requests } = await runWithRoutedResponses(
        ['comment', 'create', '--task-id', '1019', '--content', '调整成员', '--executor', '5'],
        (request) => {
          if (request.url.includes('/api/daemon/session/readUnread'))
            return { text: '', count: 1, injectedCount: 0, throughEventId: 12 }
          return {
            id: 99,
            taskId: 1019,
            agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 5 }],
          }
        },
        { cwd },
      )

      expect(result.exitCode).toBe(0)
      expect(requests).toHaveLength(1)
      expect(requests[0]?.request.url).toContain('/api/comment/create')
      expect(requests[0]?.body).toMatchObject({
        agentChanges: [{ action: 'assign_role', role: 'executor', toAgentId: 5 }],
      })
    } finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })
})
