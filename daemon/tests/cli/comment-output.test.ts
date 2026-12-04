import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { COMMENT_CREATE_FIELDS, COMMENT_CREATE_REMINDER } from '../../src/cli/commands/comment.js'
import { runWithJsonResponse, runWithRoutedResponses } from './run-cli-test-helpers'

describe('comment create CLI output', () => {
  it('投影字段集不含 content 与作者字段', () => {
    expect(COMMENT_CREATE_FIELDS).not.toContain('content')
    expect(COMMENT_CREATE_FIELDS).not.toContain('authorId')
    expect(COMMENT_CREATE_FIELDS).not.toContain('authorType')
    expect(COMMENT_CREATE_FIELDS).not.toContain('createdAt')
  })

  it('默认输出不含评论正文与作者字段，带 turn 提醒', async () => {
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
    expect(result.stdout).not.toContain('authorId')
    expect(result.stdout).toContain(COMMENT_CREATE_REMINDER)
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

  it('--json 与 TOON 输出同一个 view，不含正文与作者字段', async () => {
    const content = '完整正文'
    const { result } = await runWithJsonResponse(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', 'hello'],
      { id: 12, content, authorId: 7, createdAt: 1756512345678 },
    )

    expect(JSON.parse(result.stdout)).toEqual({ id: 12, hint: COMMENT_CREATE_REMINDER })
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
      expect(result.stdout).toContain('peer')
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
      expect(parsed.status).toBe('held')
      expect(parsed.hint).toContain('有 2 条更新（最新 #14），可能已经在你的上下文里。')
      expect(parsed.hint).toContain('看到这些更新后，判断这条评论是否仍然成立')
      expect(parsed.hint).toContain('held-reply-1019.md')
      expect(parsed.text).toBeUndefined()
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

  it('普通评论的 hint 就是原句', async () => {
    const { result } = await runWithJsonResponse(
      ['--json', 'comment', 'create', '--task-id', '1019', '--content', 'hi'],
      { id: 12 },
    )

    expect(JSON.parse(result.stdout).hint).toBe(COMMENT_CREATE_REMINDER)
  })

  it('提案 hint = 场景信息 + 原句', async () => {
    const { result } = await runWithJsonResponse(
      [
        '--json',
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '提案',
        '--workflow-action',
        'proposal',
      ],
      { id: 12, workflowAction: 'proposal' },
    )

    const hint = JSON.parse(result.stdout).hint as string
    expect(hint.startsWith('已呈报；reviewer accept')).toBe(true)
    expect(hint.endsWith(COMMENT_CREATE_REMINDER)).toBe(true)
  })

  it('普通评论 @ 用户的 hint 说明这是普通呈报、不改变阶段', async () => {
    const { result } = await runWithJsonResponse(
      [
        '--json',
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '汇报 [@Boss](mention://user/1)',
      ],
      { id: 12 },
    )

    const hint = JSON.parse(result.stdout).hint as string
    expect(
      hint.startsWith(
        '这是一条普通呈报，不改变阶段；reviewer accept（没有独立 reviewer 时自己 accept）即为审查通过。',
      ),
    ).toBe(true)
    expect(hint.endsWith(COMMENT_CREATE_REMINDER)).toBe(true)
  })

  it('accept 提案的 hint 提示等负责人确认后由 executor 实施', async () => {
    const { result } = await runWithJsonResponse(
      [
        '--json',
        'comment',
        'create',
        '--task-id',
        '1019',
        '--workflow-action',
        'accept',
        '--reaction-to',
        '5',
      ],
      {
        id: 12,
        workflowAction: 'accept',
        reactionToEventId: 5,
        reactionToWorkflowAction: 'proposal',
      },
    )

    const hint = JSON.parse(result.stdout).hint as string
    expect(hint.startsWith('审查已通过，等负责人确认后 executor 实施。')).toBe(true)
    expect(hint.endsWith(COMMENT_CREATE_REMINDER)).toBe(true)
  })

  it.each(['acceptance', undefined])(
    'accept 非提案（%s）的 hint 只说明审查通过',
    async (reactionToWorkflowAction) => {
      const { result } = await runWithJsonResponse(
        [
          '--json',
          'comment',
          'create',
          '--task-id',
          '1019',
          '--workflow-action',
          'accept',
          '--reaction-to',
          '5',
        ],
        {
          id: 12,
          workflowAction: 'accept',
          reactionToEventId: 5,
          ...(reactionToWorkflowAction === undefined ? {} : { reactionToWorkflowAction }),
        },
      )

      const hint = JSON.parse(result.stdout).hint as string
      expect(hint.startsWith('审查已通过。')).toBe(true)
      expect(hint.endsWith(COMMENT_CREATE_REMINDER)).toBe(true)
    },
  )

  it.each(['reject', 'confirm', 'rediscuss', 'end'])(
    '%s 的 hint 只有原句（防止阶段话术回加）',
    async (action) => {
      const { result } = await runWithJsonResponse(
        [
          '--json',
          'comment',
          'create',
          '--task-id',
          '1019',
          '--workflow-action',
          action,
          '--reaction-to',
          '5',
        ],
        { id: 12, workflowAction: action, reactionToEventId: 5 },
      )

      expect(JSON.parse(result.stdout).hint).toBe(COMMENT_CREATE_REMINDER)
    },
  )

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

  it('--reaction-to 原样转发给 server', async () => {
    const { result, requests } = await runWithJsonResponse(
      [
        'comment',
        'create',
        '--task-id',
        '1019',
        '--content',
        '[@boss](mention://user/1) 进展',
        '--reaction-to',
        '77',
      ],
      { id: 12, taskId: 1019 },
    )

    expect(result.exitCode).toBe(0)
    expect(requests[0].body).toMatchObject({ reactionToEventId: 77 })
  })

  it('server 拒绝 @ 用户时透出门禁报文并非零退出', async () => {
    const message =
      '要 @ 用户，请用 --reaction-to 锚定一条用户评论、用户创建的任务描述、流程动作或自动跟进；提案/验收呈报不用锚点。审查者和其他 Agent 还要求那条消息 @ 过自己。'
    const { result } = await runWithRoutedResponses(
      ['comment', 'create', '--task-id', '1019', '--content', '[@boss](mention://user/1) 进展'],
      (request) => {
        if (request.url.includes('/api/daemon/session/readUnread'))
          return { text: '', count: 0, injectedCount: 0, throughEventId: 0 }
        return Response.json({ code: 'BRIEFING_NOT_ALLOWED', message }, { status: 403 })
      },
    )

    expect(result.exitCode).not.toBe(0)
    expect(result.stdout + result.stderr).toContain(message)
  })
})
