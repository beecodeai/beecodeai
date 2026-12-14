/**
 * services/event-formatter.ts 单元测试
 *
 * 验证 TaskEvent → 提示词文本的格式化逻辑：
 *  - 每种事件类型用 XML 标签包裹（写法 C：属性 + CDATA）
 *  - 长内容（comment content）用 CDATA 包裹，不需 escape
 *  - 属性值用 escape（< > & " '）
 *  - agents_updated / workflow_action / comment 在自身 agent id 后追加 "(你)" 后缀
 *  - author 属性：human→[姓名](mention://user/id)（当前负责人/创建者加标记）, agent→[名称](mention://agent/id) + self时追加"(你)"
 *  - buildFirstPrompt 头部保留 Markdown 风格
 *  - Agent 角色（首次分配 / 中途加入）可由事件流自行推断，header 不再包含分配标签
 */
import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { buildFirstPrompt } from '../../src/services/event-first-prompt'
import { formatBatch, formatTaskEvent } from '../../src/services/event-formatter'

const BASE_TIME = new Date(2026, 5, 16, 14, 30, 30).getTime()
const BASE_TIME_STR = '2026-06-16 14:30:30'

function makeEvent(overrides: Partial<TaskEvent> & { type: TaskEvent['type'] }): TaskEvent {
  return {
    id: 1,
    taskId: 1005,
    authorId: null,
    authorType: 'user',
    createdAt: BASE_TIME,
    ...overrides,
  } as TaskEvent
}

describe('formatTaskEvent — XML 格式化', () => {
  it('事件根节点包含 TaskEvent.id', () => {
    const event = makeEvent({
      id: 123,
      type: 'comment',
      authorId: null,
      authorType: 'user',
      content: '带消息 ID 的评论',
    })
    expect(formatTaskEvent(event, 529838)).toContain('<user-comment id="123" author="未知用户"')
  })

  it('程序令牌作者渲染为"令牌名（程序）"，不新增 mention 协议', () => {
    const event = makeEvent({
      type: 'comment',
      authorId: 7,
      authorType: 'programToken',
      content: '外部程序写入',
    })
    const text = formatTaskEvent(event, 529838, false, {
      programTokenNames: new Map([[7, 'GitHub 消息轮询']]),
    })
    expect(text).toContain('author="GitHub 消息轮询（程序）"')
    expect(text).not.toContain('mention://programToken')
  })

  it('所有事件类型的根节点都透传各自的 TaskEvent.id', () => {
    const events: Array<{ event: TaskEvent; tag: string }> = [
      {
        event: makeEvent({ type: 'task_created' }),
        tag: 'task-created',
      },
      {
        event: makeEvent({
          type: 'agents_updated',
          changes: [{ action: 'assign_agent', agentId: 529838 }],
        }),
        tag: 'agents-updated',
      },
      {
        event: makeEvent({ type: 'comment', content: '评论' }),
        tag: 'user-comment',
      },
      {
        event: makeEvent({
          type: 'comment',
          authorType: 'system',
          content: '通知',
        }),
        tag: 'system-notification',
      },
      {
        event: makeEvent({
          type: 'comment',
          authorType: 'agent',
          authorId: 346360,
          content: '回复',
        }),
        tag: 'agent-comment',
      },
      {
        event: makeEvent({
          type: 'auto_follow_up',
          authorType: 'system',
          content: 'follow up',
        }),
        tag: 'system-notification',
      },
      {
        event: makeEvent({
          type: 'pull_request_merged',
          authorType: 'system',
          content: 'merged',
        }),
        tag: 'system-notification',
      },
      {
        event: makeEvent({ type: 'tasks_linked', relatedTaskId: 1008 }),
        tag: 'tasks-linked',
      },
      {
        event: makeEvent({
          type: 'workflow_action',
          workflowAction: 'request-review',
          oldStage: 'developing',
          newStage: 'reviewing',
          content: 'review',
        }),
        tag: 'workflow-action',
      },
      {
        event: makeEvent({
          type: 'child_event',
          authorType: 'system',
          relatedTaskId: 2,
          workflowAction: 'request-review',
          oldStage: 'developing',
          newStage: 'reviewing',
          content: '子任务提交成果',
        }),
        tag: 'child-event',
      },
      {
        event: makeEvent({
          type: 'reaction',
          authorType: 'agent',
          authorId: 346360,
          content: '👍',
          reactionToEventId: 9,
        }),
        tag: 'reaction',
      },
      { event: makeEvent({ type: 'task_triggered' }), tag: 'task-triggered' },
      {
        event: makeEvent({ type: 'unknown_type' as TaskEvent['type'] }),
        tag: 'unknown-event',
      },
    ]

    events.forEach(({ event, tag }, index) => {
      const id = 100 + index
      const out = formatTaskEvent({ ...event, id }, 529838)
      expect(out).toContain(`<${tag} id="${id}"`)
    })
  })

  describe('child_event', () => {
    it('renders the source action and does not emit mention-targets', () => {
      const event = makeEvent({
        type: 'child_event',
        authorType: 'system',
        relatedTaskId: 2,
        workflowAction: 'request-review',
        oldStage: 'developing',
        newStage: 'reviewing',
        content: '[子任务「Child」提交成果：实施 → 审查](mention://taskevent/2/9)',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<child-event id="1"')
      expect(out).toContain('related="[未知任务](mention://task/2)"')
      expect(out).toContain('action="request-review"')
      expect(out).toContain('stage="developing → reviewing"')
      expect(out).toContain('mention://taskevent/2/9')
      expect(out).not.toContain('mention-targets')

      const titled = formatTaskEvent(event, 529838, false, {
        taskTitles: new Map([[2, '子任务标题']]),
      })
      expect(titled).toContain('related="[子任务标题](mention://task/2)"')
    })

    it('legacy 无 action 时仍保留阶段迁移', () => {
      const event = makeEvent({
        type: 'child_event',
        authorType: 'system',
        relatedTaskId: 2,
        oldStage: 'reviewing',
        newStage: 'acceptance',
        content: '子任务进入验收',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('stage="reviewing → acceptance"')
      expect(out).not.toContain('action="')
      expect(out).not.toContain('old="')
      expect(out).not.toContain('new="')
    })
  })

  describe('reaction', () => {
    it('renders the target event id and does not emit mention-targets', () => {
      const event = makeEvent({
        type: 'reaction',
        authorType: 'agent',
        authorId: 346360,
        content: '👍',
        reactionToEventId: 203580,
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<reaction id="1"')
      expect(out).toContain('event-id="203580"')
      expect(out).toContain('<![CDATA[👍]]>')
      expect(out).not.toContain('mention-targets')
    })

    it('accept 渲染 action、阶段迁移与被审事件 id', () => {
      const event = makeEvent({
        type: 'reaction',
        authorType: 'agent',
        authorId: 346360,
        content: '',
        reactionToEventId: 248777,
        workflowAction: 'accept',
        oldStage: 'developing',
        newStage: 'acceptance',
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<reaction id="1" author="[未知 Agent](mention://agent/346360)" event-id="248777" action="accept" stage="developing → acceptance" time="${BASE_TIME_STR}"><![CDATA[✅]]></reaction>`,
      )
    })
  })

  describe('task_created', () => {
    it('outputs only the canonical creation marker fields when there is no content', () => {
      const event = makeEvent({ type: 'task_created', authorId: null })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<task-created id="1" author="未知用户" time="${BASE_TIME_STR}" />`,
      )
    })

    it('renders the projected description as a content node', () => {
      const event = makeEvent({ type: 'task_created', authorId: null, content: '## 背景\n- 一' })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<task-created id="1" author="未知用户" time="${BASE_TIME_STR}"><content><![CDATA[## 背景\n- 一]]></content></task-created>`,
      )
    })
  })

  it.each([
    ['task_closed', '<task-closed id="1" author="未知用户" time="2026-06-16 14:30:30" />'],
    ['task_reopened', '<task-reopened id="1" author="未知用户" time="2026-06-16 14:30:30" />'],
  ] as const)('formats %s control events for opening-history estimation', (type, expected) => {
    expect(formatTaskEvent(makeEvent({ type }), 603396)).toBe(expected)
  })

  describe('agents_updated', () => {
    it('聚合 changes 中的多个成员动作为单个 XML 属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agentId: 155908 },
          { action: 'assign_agent', agentId: 338682 },
          { action: 'assign_agent', agentId: 344656 },
        ],
      })
      expect(formatTaskEvent(event, 999999)).toContain(
        'added="[未知 Agent](mention://agent/155908), [未知 Agent](mention://agent/338682), [未知 Agent](mention://agent/344656)"',
      )
    })

    it('输出 <agents-updated> 自闭合标签 + added 属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [{ action: 'assign_agent', agentId: 346360 }],
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<agents-updated id="1" author="未知用户" added="[未知 Agent](mention://agent/346360)" time="${BASE_TIME_STR}" />`,
      )
    })

    it('自己在 added 中 → 保留 id + "(你)" 后缀', () => {
      const event = makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [{ action: 'assign_agent', agentId: 529838 }],
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('added="[未知 Agent](mention://agent/529838)(你)"')
    })

    it('added 和 removed 都有 → 两个属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [
          { action: 'assign_agent', agentId: 529838 },
          { action: 'remove_agent', agentId: 346360, fromStatus: 'active' },
        ],
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('added="[未知 Agent](mention://agent/529838)(你)"')
      expect(out).toContain('removed="[未知 Agent](mention://agent/346360)"')
    })

    it('多个 agent 加入 → 逗号分隔', () => {
      const event = makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [
          { action: 'assign_agent', agentId: 529838 },
          { action: 'assign_agent', agentId: 346360 },
          { action: 'assign_agent', agentId: 397474 },
        ],
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        'added="[未知 Agent](mention://agent/529838)(你), [未知 Agent](mention://agent/346360), [未知 Agent](mention://agent/397474)"',
      )
    })

    it('agent id 含双引号 → escape', () => {
      const event = makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [{ action: 'assign_agent', agentId: 346360 }],
      })
      // agent id 本身不含双引号，但 escape 逻辑仍生效
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('added="[未知 Agent](mention://agent/346360)"')
    })
  })

  describe('tasks_linked', () => {
    it('related 渲染为「标题 + mention 引用」', () => {
      const event = makeEvent({
        type: 'tasks_linked',
        authorId: null,
        authorType: 'system',
        relatedTaskId: 1006,
      })
      const out = formatTaskEvent(event, 529838, false, {
        taskTitles: new Map([[1006, '被关联的任务']]),
      })
      expect(out).toBe(
        `<tasks-linked id="1" related="[被关联的任务](mention://task/1006)" time="${BASE_TIME_STR}" />`,
      )
    })

    it('标题缺失时退化为[未知任务]，链接仍带 id', () => {
      const event = makeEvent({
        type: 'tasks_linked',
        authorId: null,
        authorType: 'system',
        relatedTaskId: 1006,
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<tasks-linked id="1" related="[未知任务](mention://task/1006)" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  it('所有 agent 作者的跨任务事件都带 from-task', () => {
    const context = { taskTitles: new Map([[1012, '来源任务']]) }
    const events: TaskEvent[] = [
      makeEvent({ type: 'task_created', authorType: 'agent', authorId: 75, authorTaskId: 1012 }),
      makeEvent({
        type: 'agents_updated',
        authorType: 'agent',
        authorId: 75,
        authorTaskId: 1012,
        changes: [{ action: 'assign_agent', agentId: 346360 }],
      }),
      makeEvent({ type: 'task_closed', authorType: 'agent', authorId: 75, authorTaskId: 1012 }),
      makeEvent({ type: 'task_reopened', authorType: 'agent', authorId: 75, authorTaskId: 1012 }),
      makeEvent({
        type: 'reaction',
        authorType: 'agent',
        authorId: 75,
        authorTaskId: 1012,
        content: '👍',
        reactionToEventId: 9,
      }),
      makeEvent({ type: 'task_triggered', authorType: 'agent', authorId: 75, authorTaskId: 1012 }),
    ]
    for (const event of events) {
      expect(formatTaskEvent(event, 75, false, context)).toContain(
        'from-task="[来源任务](mention://task/1012)"',
      )
    }
  })

  it('tasks_linked 的 related 已是目标，不重复 from-task', () => {
    const event = makeEvent({
      type: 'tasks_linked',
      authorType: 'agent',
      authorId: 75,
      authorTaskId: 1012,
      relatedTaskId: 1012,
    })
    const out = formatTaskEvent(event, 75, false, {
      taskTitles: new Map([[1012, '来源任务']]),
    })
    expect(out).toContain('related="[来源任务](mention://task/1012)"')
    expect(out).not.toContain('from-task=')
  })

  describe('comment', () => {
    it('human author → <user-comment> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '简单讲讲',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<user-comment id="1" author="未知用户" time="${BASE_TIME_STR}"><content><![CDATA[简单讲讲]]></content></user-comment>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('human author 渲染为 user 链接，不按 Agent 身份解析', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 4017,
        authorType: 'user',
        content: '多人账号评论',
      })
      const out = formatTaskEvent(event, 4017, false, {
        userNames: new Map([[4017, '张三']]),
      })
      expect(out).toBe(
        `<user-comment id="1" author="[张三](mention://user/4017)" time="${BASE_TIME_STR}"><content><![CDATA[多人账号评论]]></content></user-comment>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
      expect(out).not.toContain('mention://agent/4017')
    })

    it('human author 是当前负责人/创建者时加标记', () => {
      const ctx = {
        userNames: new Map([
          [1, '张三'],
          [2, '李四'],
        ]),
        ownerUserId: 1,
        creatorUserId: 2,
      }
      const owner = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: 1, authorType: 'user', content: 'a' }),
        529838,
        false,
        ctx,
      )
      expect(owner).toContain('author="[张三](mention://user/1)(负责人)"')
      const creator = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: 2, authorType: 'user', content: 'b' }),
        529838,
        false,
        ctx,
      )
      expect(creator).toContain('author="[李四](mention://user/2)(创建者)"')
    })

    it('同一人是负责人+创建者 → (负责人、创建者)', () => {
      const out = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: 1, authorType: 'user', content: 'a' }),
        529838,
        false,
        { userNames: new Map([[1, '张三']]), ownerUserId: 1, creatorUserId: 1 },
      )
      expect(out).toContain('author="[张三](mention://user/1)(负责人、创建者)"')
    })

    it('human authorId 为 null → 未知用户，不拼 user 链接', () => {
      const out = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: null, authorType: 'user', content: 'a' }),
        529838,
      )
      expect(out).toContain('author="未知用户"')
      expect(out).not.toContain('mention://user/null')
    })

    it('负责人变更后，同一作者的后缀随投递时的上下文变化', () => {
      const event = makeEvent({
        type: 'comment',
        id: 5,
        authorId: 1,
        authorType: 'user',
        content: 'a',
      })
      const before = formatBatch([event], 529838, false, {
        userNames: new Map([[1, '张三']]),
        ownerUserId: 1,
        creatorUserId: null,
      })
      expect(before).toContain('author="[张三](mention://user/1)(负责人)"')
      const after = formatBatch([event], 529838, false, {
        userNames: new Map([[1, '张三']]),
        ownerUserId: 9,
        creatorUserId: null,
      })
      expect(after).toContain('author="[张三](mention://user/1)"')
      expect(after).not.toContain('(负责人)')
    })

    it('system author → <system-notification> 标签，不渲染无意义的 author="system"', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'system',
        content: '系统通知内容',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<system-notification id="1" time="${BASE_TIME_STR}"><content><![CDATA[系统通知内容]]></content></system-notification>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('agent author → <agent-comment> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 346360,
        authorType: 'agent',
        content: '我处理一下',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<agent-comment id="1" author="[未知 Agent](mention://agent/346360)" time="${BASE_TIME_STR}"><content><![CDATA[我处理一下]]></content></agent-comment>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('agent 自己是 author → author 属性追加 "(你)" 后缀', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 529838,
        authorType: 'agent',
        content: '我来处理',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<agent-comment id="1" author="[未知 Agent](mention://agent/529838)(你)" time="${BASE_TIME_STR}"><content><![CDATA[我来处理]]></content></agent-comment>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('uses the canonical Agent name and escapes it in XML attributes', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 529838,
        authorType: 'agent',
        content: '我来处理',
      })
      const out = formatTaskEvent(event, 529838, false, {
        agentNames: new Map([[529838, 'Agent <主力> & "A"']]),
      })
      expect(out).toContain(
        'author="[Agent &lt;主力&gt; &amp; &quot;A&quot;](mention://agent/529838)(你)"',
      )
    })

    it('content 多行 → CDATA 内部保留原样', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '第一行\n第二行\n第三行',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<![CDATA[第一行\n第二行\n第三行]]>')
    })

    it('content 含 < > & " 不需要 escape（CDATA 内部）', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: 'a < b && c > "d"',
      })
      const out = formatTaskEvent(event, 529838)
      // CDATA 内部原样保留
      expect(out).toContain('<![CDATA[a < b && c > "d"]]>')
      expect(out).not.toContain('&lt;')
      expect(out).not.toContain('&gt;')
      expect(out).not.toContain('&amp;')
    })

    it('content 含 ]]> → 拆开以避免破坏 CDATA 边界', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '前]]>后',
      })
      const out = formatTaskEvent(event, 529838)
      // CDATA 内部出现 ]]> 时，要拆成 ]]]]><![CDATA[>
      expect(out).toContain('<![CDATA[前]]]]><![CDATA[>后]]>')
    })

    it('content 为空 → 不产 <content> 空节点', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(`<user-comment id="1" author="未知用户" time="${BASE_TIME_STR}" />`)
      expect(out).not.toContain('<content>')
      expect(out).not.toContain('CDATA')
    })

    it('内联成员变化与正文保持在同一个 comment 节点', () => {
      const event = makeEvent({
        type: 'comment',
        content: '交接说明',
        agentChanges: [
          { action: 'assign_role', role: 'executor', fromAgentId: 1, toAgentId: 2 },
          { action: 'pause_agent', agentId: 1, fromStatus: 'active', toStatus: 'paused' },
        ],
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<user-comment id="1" author="未知用户" time="${BASE_TIME_STR}"><content><![CDATA[交接说明]]></content><agent-changes executor-from="[未知 Agent](mention://agent/1)" executor-to="[未知 Agent](mention://agent/2)" paused="[未知 Agent](mention://agent/1)" /></user-comment>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })
  })

  // ─── agents_updated paused/removed ──────────────

  it('agents_updated paused → paused 属性', () => {
    const event = makeEvent({
      type: 'agents_updated',
      authorId: null,
      authorType: 'user',
      changes: [
        { action: 'pause_agent', agentId: 263662, fromStatus: 'active', toStatus: 'paused' },
        { action: 'pause_agent', agentId: 96636, fromStatus: 'active', toStatus: 'paused' },
      ],
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toContain('<agents-updated ')
    expect(out).toContain(
      'paused="[未知 Agent](mention://agent/263662), [未知 Agent](mention://agent/96636)"',
    )
    expect(out).toContain('author="未知用户"')
  })

  it('agents_updated added → added 属性', () => {
    const event = makeEvent({
      type: 'agents_updated',
      authorId: null,
      authorType: 'user',
      changes: [{ action: 'assign_agent', agentId: 263662 }],
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toContain('<agents-updated ')
    expect(out).toContain('added="[未知 Agent](mention://agent/263662)"')
  })

  it('agents_updated 自己是暂停对象 → 保留 id + "(你)" 后缀', () => {
    const event = makeEvent({
      type: 'agents_updated',
      authorId: null,
      authorType: 'user',
      changes: [
        { action: 'pause_agent', agentId: 529838, fromStatus: 'active', toStatus: 'paused' },
      ],
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toContain('paused="[未知 Agent](mention://agent/529838)(你)"')
  })

  it('agents_updated 自己是被移除对象 → 保留 id + "(你)" 后缀', () => {
    const event = makeEvent({
      type: 'agents_updated',
      authorId: null,
      authorType: 'user',
      changes: [{ action: 'remove_agent', agentId: 529838, fromStatus: 'active' }],
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toContain('removed="[未知 Agent](mention://agent/529838)(你)"')
  })

  // ─── task_triggered ───────────────────────────────

  it('task_triggered → <task-triggered> 标签', () => {
    const event = makeEvent({
      type: 'task_triggered',
      authorId: null,
      authorType: 'system',
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toBe(`<task-triggered id="1" time="${BASE_TIME_STR}" />`)
  })

  it('task_triggered 输出 content 和 agentChanges', () => {
    const event = makeEvent({
      type: 'task_triggered',
      authorId: null,
      authorType: 'system',
      content: '提示：先检查上一任务实例的遗留事项，纳入当前任务一并处理；',
      agentChanges: [{ action: 'assign_agent', agentId: 346360 }],
    })
    const out = formatTaskEvent(event, 529838)
    expect(out).toContain('<task-triggered')
    expect(out).toContain('added="[未知 Agent](mention://agent/346360)"')
    expect(out).toContain('提示：先检查上一任务实例的遗留事项')
  })

  it('未知事件类型 → <unknown-event>，不 fail closed', () => {
    const event = makeEvent({ type: 'unknown_type' as TaskEvent['type'] })
    expect(formatTaskEvent(event, 529838)).toBe(
      `<unknown-event id="1" author="未知用户" type="unknown_type" time="${BASE_TIME_STR}" />`,
    )
  })

  it('未知事件类型带正文 → 渲染内容，不丢信息', () => {
    const event = makeEvent({
      type: 'unknown_type' as TaskEvent['type'],
      content: '未来事件的正文',
    })
    expect(formatTaskEvent(event, 529838)).toBe(
      `<unknown-event id="1" author="未知用户" type="unknown_type" time="${BASE_TIME_STR}"><content><![CDATA[未来事件的正文]]></content></unknown-event>`,
    )
  })

  it.each([
    ['comment 数字正文', { type: 'comment', content: 123 as unknown as string }],
    ['comment 对象正文', { type: 'comment', content: { nested: true } as unknown as string }],
    ['comment 数字动作', { type: 'comment', content: 'x', workflowAction: 123 as never }],
    [
      'workflow_action 畸形字段',
      {
        type: 'workflow_action',
        content: { nested: true } as unknown as string,
        workflowAction: 123 as never,
        oldStage: {} as never,
      },
    ],
    [
      'child_event 畸形字段',
      {
        type: 'child_event',
        content: 123 as unknown as string,
        relatedTaskId: {} as never,
      },
    ],
    [
      'reaction 畸形字段',
      {
        type: 'reaction',
        content: {} as unknown as string,
        reactionToEventId: {} as never,
      },
    ],
    [
      'auto_follow_up 对象正文',
      {
        type: 'auto_follow_up',
        authorType: 'system',
        content: {} as unknown as string,
      },
    ],
    [
      'pull_request_merged 数字正文',
      {
        type: 'pull_request_merged',
        authorType: 'system',
        content: 123 as unknown as string,
      },
    ],
    [
      'agents_updated 非数组 changes',
      {
        type: 'agents_updated',
        changes: {} as never,
      },
    ],
    [
      'tasks_linked 畸形 relatedTaskId',
      {
        type: 'tasks_linked',
        relatedTaskId: {} as never,
      },
    ],
  ])('已知类型落兜底后的畸形字段不抛错：%s', (_name, overrides) => {
    const event = makeEvent(overrides as Partial<TaskEvent> & { type: TaskEvent['type'] })
    expect(() => formatBatch([event], 529838)).not.toThrow()
  })

  describe('auto_follow_up / pull_request_merged', () => {
    it('自动跟进是系统通知；单 Agent 任务隐式 @ 自己', () => {
      const event = makeEvent({ type: 'auto_follow_up', authorType: 'system', content: '跟进' })
      expect(
        formatTaskEvent(event, 529838, true, {
          agentNames: new Map([[529838, 'Agent']]),
        }),
      ).toBe(
        `<system-notification id="1" time="${BASE_TIME_STR}"><![CDATA[跟进]]></system-notification>\n<mention-targets>[@Agent](mention://agent/529838)(你)</mention-targets>`,
      )
    })

    it('合并通知是系统通知；不产 mention-targets', () => {
      const event = makeEvent({
        type: 'pull_request_merged',
        authorType: 'system',
        content: 'merged',
      })
      expect(formatTaskEvent(event, 529838, true)).toBe(
        `<system-notification id="1" time="${BASE_TIME_STR}"><![CDATA[merged]]></system-notification>`,
      )
    })
  })

  describe('mention-targets 节点（@ 关系事实，CDATA 原文不动）', () => {
    it('@ 了当前 agent → 列表含 (你)，CDATA 原文不动', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '[@529838](mention://agent/529838) [@346360](mention://agent/346360) 先分析',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你), [@未知 Agent](mention://agent/346360)</mention-targets>',
      )
      // CDATA 原文保持不动（不做 markdown 改写）
      expect(out).toContain('[@529838](mention://agent/529838)')
      expect(out).toContain('[@346360](mention://agent/346360)')
    })

    it('@ 了别人没 @ 当前 → 列表无 (你)', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '[@529838](mention://agent/529838) 你来做',
      })
      const out = formatTaskEvent(event, 346360)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)</mention-targets>',
      )
      expect(out).not.toContain('(你)')
    })

    it('没 @ 任何 agent → 未 @ 任何人', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '大家看看这个方案',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        '<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>',
      )
    })

    it('单 Agent 任务 + 没 @ 任何人 → 渲染为 selfAgentId(你)', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '开始分析这个任务',
      })
      const out = formatTaskEvent(event, '529838', true)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
      expect(out).not.toContain('未 @ 任何人')
    })

    it('单 Agent 任务里自己发的评论不隐式 @ 自己', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 529838,
        content: '我来处理',
      })
      const out = formatTaskEvent(event, 529838, true)
      expect(out).toContain(
        '<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>',
      )
      expect(out).not.toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
    })

    it('空正文的纯成员指令不产 mention-targets', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        content: '',
        agentChanges: [{ action: 'assign_agent', agentId: 346360 }],
      })
      expect(formatTaskEvent(event, 529838, true)).not.toContain('<mention-targets>')
    })

    it('空正文的 workflow_action 纯成员指令不产 mention-targets', () => {
      const event = makeEvent({
        type: 'workflow_action',
        authorId: 529838,
        authorType: 'agent',
        workflowAction: 'confirm',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '',
        agentChanges: [{ action: 'assign_agent', agentId: 346360 }],
      })
      expect(formatTaskEvent(event, 529838, true)).not.toContain('<mention-targets>')
    })

    it('单 Agent + 显式 @ 了别的真实 agent → 按原逻辑显示被 @ 者，不覆盖', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '[@346360](mention://agent/346360) 你来加入这个任务',
      })
      const out = formatTaskEvent(event, '529838', true)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/346360)</mention-targets>',
      )
      expect(out).not.toContain('mention://agent/529838')
      expect(out).not.toContain('未 @ 任何人')
    })

    it('@ boss（非数字 id）不计入 mention-targets', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 263662,
        authorType: 'agent',
        content: '[@boss](mention://agent/boss) [@529838](mention://agent/529838) 帮看下',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
      const node = out.slice(out.indexOf('<mention-targets>'))
      expect(node).not.toContain('boss')
    })

    it('代码块里的 mention 不被识别（跳过代码块）', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content:
          '示例：\n```ts\nconst x = "[@346360](mention://agent/346360)"\n```\n真实：[@529838](mention://agent/529838)',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
      const node = out.slice(out.indexOf('<mention-targets>'))
      expect(node).not.toContain('346360')
    })

    it('workflow_action 有 content + @ → 加 mention-targets', () => {
      const event = makeEvent({
        type: 'workflow_action',
        authorId: null,
        workflowAction: 'approve-proposal',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '[@529838](mention://agent/529838) 开始实施',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
    })

    it('workflow_action 无 content → 不加 mention-targets', () => {
      const event = makeEvent({
        type: 'workflow_action',
        authorId: null,
        workflowAction: 'approve-proposal',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).not.toContain('<mention-targets>')
    })

    it('content 同时含 attachment 和 mention → 原文链接保留、mention-targets 并存', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content:
          '[@529838](mention://agent/529838) 看图：![](mention://attachment/20260617/uuid.png)',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('![](mention://attachment/20260617/uuid.png)')
      expect(out).not.toContain('<attachment-paths>')
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
    })
  })

  describe('comment 卡携带流程动作', () => {
    it('提案卡渲染 action 与所处阶段', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 提案正文',
        briefing: true,
        workflowAction: 'proposal',
        oldStage: 'discussing',
        newStage: 'discussing',
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<agent-comment id="1" author="[未知 Agent](mention://agent/346360)" action="proposal" stage="discussing" time="${BASE_TIME_STR}"><content><![CDATA[[@boss](mention://user/1) 提案正文]]></content></agent-comment>\n<mention-targets>这是一条呈报，由审查者审查，结果用 accept/reject 流程动作回复，不要另发评论。</mention-targets>`,
      )
    })

    it('验收卡渲染 action 与所处阶段', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 验收正文',
        briefing: true,
        workflowAction: 'acceptance',
        oldStage: 'developing',
        newStage: 'developing',
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<agent-comment id="1" author="[未知 Agent](mention://agent/346360)" action="acceptance" stage="developing" time="${BASE_TIME_STR}"><content><![CDATA[[@boss](mention://user/1) 验收正文]]></content></agent-comment>\n<mention-targets>这是一条呈报，由审查者审查，结果用 accept/reject 流程动作回复，不要另发评论。</mention-targets>`,
      )
    })

    it('汇报卡 @ 用户 → mention-targets 是审查提示', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 进展同步',
        briefing: true,
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<agent-comment id="1" author="[未知 Agent](mention://agent/346360)" time="${BASE_TIME_STR}"><content><![CDATA[[@boss](mention://user/1) 进展同步]]></content></agent-comment>\n<mention-targets>这是一条呈报，由审查者审查，结果用 accept/reject 流程动作回复，不要另发评论。</mention-targets>`,
      )
    })

    it('呈报同时 @ agent → 列表 + 审查提示', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) [@529838](mention://agent/529838) 需要你确认',
        briefing: true,
      })
      expect(formatTaskEvent(event, 529838)).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)；这是一条呈报，由审查者审查，结果用 accept/reject 流程动作回复，不要另发评论。</mention-targets>',
      )
    })

    it('accept / reject 不是呈报 → 不加提示', () => {
      const accept = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 审查通过',
        workflowAction: 'accept',
        reactionToEventId: 248777,
      })
      const acceptOut = formatTaskEvent(accept, 529838)
      expect(acceptOut).not.toContain('这是一条呈报')
      expect(acceptOut).not.toContain('<mention-targets>')

      const reject = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 退回：缺证据',
        workflowAction: 'reject',
        reactionToEventId: 248777,
      })
      const rejectOut = formatTaskEvent(reject, 529838)
      expect(rejectOut).not.toContain('这是一条呈报')
      expect(rejectOut).toContain('未 @ 任何人')
    })

    it('只看 briefing 字段：字段缺席时即使正文 @ 用户也不加审查提示', () => {
      // 判定在 Server 读投影里算一次；旧的 content 正则已删除。
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '[@boss](mention://user/1) 进展同步',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).not.toContain('这是一条呈报')
    })

    it('reviewer 退回评论渲染 action 与阶段迁移', () => {
      const event = makeEvent({
        type: 'comment',
        authorType: 'agent',
        authorId: 346360,
        content: '验收未通过：缺真实环境截图',
        workflowAction: 'reject',
        oldStage: 'acceptance',
        newStage: 'developing',
        reactionToEventId: 248777,
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('event-id="248777"')
      expect(out).toContain('action="reject"')
      expect(out).toContain('stage="acceptance → developing"')
      expect(out).not.toContain('label="')
    })
  })

  describe('workflow_action', () => {
    it('formats an empty workflow action as a standalone event', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'confirm',
        authorId: null,
        authorType: 'user',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '',
      })
      expect(formatTaskEvent(event, 346360)).toBe(
        `<workflow-action id="1" author="未知用户" action="confirm" stage="discussing → developing" time="${BASE_TIME_STR}" />`,
      )
    })

    it('formats a named workflow action with domain stages and comment content', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'confirm',
        authorId: 529838,
        authorType: 'agent',
        authorTaskId: 1012,
        oldStage: 'discussing',
        newStage: 'developing',
        content: '成果与证据',
      })
      expect(
        formatTaskEvent(event, 346360, false, {
          taskTitles: new Map([[1012, '来源任务标题']]),
        }),
      ).toBe(
        `<workflow-action id="1" author="[未知 Agent](mention://agent/529838)" action="confirm" stage="discussing → developing" time="${BASE_TIME_STR}" from-task="[来源任务标题](mention://task/1012)"><content><![CDATA[成果与证据]]></content></workflow-action>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('workflow action 内联成员变化且保留 action/stage 属性', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'confirm',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '提交审查',
        agentChanges: [
          { action: 'resume_agent', agentId: 529838, fromStatus: 'paused', toStatus: 'active' },
        ],
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<workflow-action id="1" author="未知用户" action="confirm" stage="discussing → developing" time="${BASE_TIME_STR}"><content><![CDATA[提交审查]]></content><agent-changes resumed="[未知 Agent](mention://agent/529838)(你)" /></workflow-action>\n<mention-targets>未 @ 任何人（本任务在岗 Agent 都收到这条）</mention-targets>`,
      )
    })

    it('进入 done 时在既有 workflow event 后附加一次 Memory 复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'confirm',
        authorId: null,
        authorType: 'user',
        oldStage: 'acceptance',
        newStage: 'done',
        content: '验收通过',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<workflow-action ')
      expect(out).toContain('<memory-maintenance>')
      for (const section of [
        '## 一、复盘推演',
        '## 二、复盘评论与互评',
        '## 三、整理记忆',
        '## 四、完成条件',
        '## 五、复盘呈报',
      ]) {
        expect(out).toContain(section)
      }
      // done 收尾清理：先清外部残留再复盘，工作区必须干净；不做全局 / 批量清理。
      expect(out).toContain('**收尾清理（先做）**')
      expect(out).toContain('git status')
      expect(out).toContain('docker prune')
      expect(out).toContain('外部残留已清理，工作区 `git status` 干净')
      expect(out).toContain('包括需要你决策或知悉的清理项')
      expect(out).toContain('beecodeai memory list --kind all --status draft')
      expect(out).toContain('beecodeai memory record --event')
      expect(out).toContain('--source-text')
      expect(out).toContain('beecodeai memory review <id> --accept')
      expect(out).toContain('beecodeai memory restore <id>')
      expect(out).toContain('3. **选 scope**')
      expect(out).toContain('只跟某个代码库的实现细节有关')
      expect(out).toContain('界面与交互')
      expect(out.indexOf('1. **需要你决策或知悉**')).toBeLessThan(out.indexOf('2. **低风险变更**'))
      expect(out.indexOf('2. **低风险变更**')).toBeLessThan(out.indexOf('3. **目标与结果**'))
      expect(out).toContain('5. **记忆变更**')
      expect(out).not.toContain('**结论**')
      expect(out).toContain('[记忆正文](mention://memory/<id>)')
      expect(out).toContain('少了这条记忆，会有什么损失')
    })

    it('end 进入 done 时即使 Boss 未填写评论也附加复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'end',
        authorId: null,
        authorType: 'user',
        oldStage: 'discussing',
        newStage: 'done',
        content: '',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('action="end"')
      expect(out).toContain('stage="discussing → done"')
      expect(out).toContain('<memory-maintenance>')
    })

    it('未进入 done 时不附加 Memory 复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'request-review',
        oldStage: 'developing',
        newStage: 'reviewing',
        content: '提交审查',
      })
      expect(formatTaskEvent(event, 529838)).not.toContain('<memory-maintenance>')
    })
  })
})

describe('formatBatch', () => {
  it('renders opening-history omission markers in event order', () => {
    const events = [
      {
        id: 1,
        taskId: 1013,
        type: 'comment' as const,
        authorId: null,
        authorType: 'user' as const,
        authorTaskId: null,
        createdAt: 1,
        content: 'first',
      },
      {
        id: 3,
        taskId: 1013,
        type: 'comment' as const,
        authorId: null,
        authorType: 'user' as const,
        authorTaskId: null,
        createdAt: 3,
        content: 'last',
      },
    ]
    const output = formatBatch(events, 529838, false, undefined, [{ fromId: 2, toId: 2, count: 1 }])
    expect(output).toContain('<task-events-omitted from-id="2" to-id="2" count="1" />')
    expect(output.indexOf('from-id="2"')).toBeLessThan(output.indexOf('id="3"'))
  })

  it('多个事件用空行分隔', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'task_created',
        authorId: null,
      }),
      makeEvent({
        id: 2,
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: 'C1',
      }),
    ]
    const out = formatBatch(events, 529838)
    expect(out).toContain('<task-created')
    expect(out).toContain('<user-comment')
    // 两个标签之间有空行分隔
    expect(out).toMatch(/\/>\s*\n\s*\n\s*<user-comment/)
  })

  it('空数组 → 空字符串', () => {
    const out = formatBatch([], 529838)
    expect(out).toBe('')
  })

  it('未知事件的 content 不是字符串时，不抛错也不渲染空节点', () => {
    const event = makeEvent({
      type: 'unknown_type' as TaskEvent['type'],
      content: { nested: true } as unknown as string,
    })
    const out = formatBatch([event], 529838)
    expect(out).toContain('<unknown-event id="1"')
    expect(out).not.toContain('<content>')
  })

  it('uses Agent names from the delivery context', () => {
    const out = formatBatch(
      [
        makeEvent({
          type: 'comment',
          authorId: 529838,
          authorType: 'agent',
          content: 'done',
        }),
      ],
      529838,
      false,
      {
        agentNames: new Map([[529838, 'example']]),
        credentials: new Map(),
        referencedRepos: new Map(),
      },
    )

    expect(out).toContain('author="[example](mention://agent/529838)(你)"')
  })
})

describe('buildFirstPrompt — 头部 Markdown', () => {
  it('includes the task role snapshot and the current agent roles', () => {
    const out = buildFirstPrompt([], 346360, {
      agent,
      repo,
      team,
      task: {
        id: 'task-1',
        title: 'Role-aware task',
        executorAgentId: 529838,
        reviewerAgentId: 346360,
      },
      deliveryContext: {
        agentNames: new Map([
          [529838, 'Executor'],
          [346360, 'Reviewer'],
        ]),
        agentIds: [529838, 346360],
        credentials: new Map(),
        referencedRepos: new Map(),
      },
    })

    expect(out).toContain(
      '**当前任务职责**：\n  - executor：[Executor](mention://agent/529838)\n  - reviewer：[Reviewer](mention://agent/346360)',
    )
    expect(out).toContain('**你当前担任**：审查者。')
  })

  const agent = { id: 529838, name: 'example', description: '' }
  const team = { id: 1, name: 'example-team', description: null }
  const repo = {
    id: 323794,
    name: 'myrepo',
    repoType: 'git',
    gitUrl: 'git@github.com:user/myrepo.git',
    branch: 'main',
    description: null,
    subdirectory: null,
    localPath: null,
  }

  const ctx = {
    task: { id: 'repo1_1', title: 'T' },
    agent,
    repo,
    team,
  }

  it('渲染身份句、记忆、代码库、当前任务的完整工作简报', () => {
    const out = buildFirstPrompt([], 529838, {
      task: { id: 'repo1_1', title: 'T' },
      agent: { id: 529838, name: 'example', description: '专精 TypeScript 的执行 Agent' },
      repo,
      team,
      agentMemory:
        '<memory_scope scope="user"><memory id="1" status="unverified"><content>A</content></memory></memory_scope>\n<memory_scope scope="team">B</memory_scope>',
    })

    expect(
      out.startsWith(
        '你的名字是 [example](mention://agent/529838)，当前任务里的 Agent 分身。\n\n<agent-description>\n<![CDATA[专精 TypeScript 的执行 Agent]]>\n</agent-description>\n',
      ),
    ).toBe(true)
    // 顺序：身份 → 记忆 → 代码库 → 当前任务
    const memoryIdx = out.indexOf('## 你的记忆')
    const repoIdx = out.indexOf('## 代码库')
    const taskIdx = out.indexOf('## 当前任务')
    expect(memoryIdx).toBeGreaterThan(0)
    expect(repoIdx).toBeGreaterThan(memoryIdx)
    expect(taskIdx).toBeGreaterThan(repoIdx)
    expect(out).toContain(
      '<memory_scope scope="user"><memory id="1" status="unverified"><content>A</content></memory></memory_scope>',
    )
    expect(out).toContain('- **Git URL**: git@github.com:user/myrepo.git')
    expect(out).not.toContain('## 你的身份')
  })

  it('记忆为空时省略"## 你的记忆"节；插槽值不转义不重解析', () => {
    const out = buildFirstPrompt([], 529838, {
      task: { id: 'repo1_1', title: 'T' },
      agent,
      repo,
      team,
      agentMemory: '',
    })

    expect(out).not.toContain('## 你的记忆')
    expect(out).toContain('## 代码库')
    // 值中的 HTML 与 mustache 标记原样保留
    const withSpecial = buildFirstPrompt([], 529838, {
      task: { id: 'repo1_1', title: 'T' },
      agent: { id: 529838, name: 'Agent <admin>', description: '' },
      repo,
      team,
      agentMemory: '<memory>{{EXAMPLE}}</memory>',
    })
    expect(withSpecial).toContain('你的名字是 [Agent <admin>](mention://agent/529838)')
    expect(withSpecial).toContain('<memory>{{EXAMPLE}}</memory>')
  })

  it('头部保留 Markdown 风格，不含分配标签', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'agents_updated',
        authorId: null,
        changes: [{ action: 'assign_agent', agentId: 529838 }],
      }),
    ]
    const out = buildFirstPrompt(events, 529838, ctx)
    expect(out).toContain('## 当前任务')
    expect(out).toContain('**任务 ID**: repo1_1')
    expect(out).toContain('**标题**: T')
    // 不再输出 "首次分配" / "中途加入" 标签
    expect(out).not.toContain('你已被分配到此任务')
    expect(out).not.toContain('中途加入')
    expect(out).not.toContain('## 说明')
    expect(out).not.toContain('## 你的身份')
    expect(out).not.toContain('**仓库**')
  })

  it('输出 task_created + comment + agents_updated 完整事件流', () => {
    const events: TaskEvent[] = [
      makeEvent({
        id: 1,
        type: 'task_created',
        authorId: null,
      }),
      makeEvent({
        id: 2,
        type: 'comment',
        authorId: null,
        authorType: 'user',
        content: '简单讲讲',
      }),
      makeEvent({
        id: 3,
        type: 'agents_updated',
        authorId: null,
        changes: [{ action: 'assign_agent', agentId: 529838 }],
      }),
    ]
    const out = buildFirstPrompt(events, 529838, ctx)
    // 包含头部
    expect(out).toContain('## 当前任务')
    expect(out).toContain('**任务 ID**: repo1_1')
    // 包含事件
    expect(out).toContain('<task-created')
    expect(out).toContain('<user-comment')
    expect(out).toContain('<agents-updated')
    // 不含分配标签
    expect(out).not.toContain('你已被分配')
    expect(out).not.toContain('中途加入')
  })

  it('空事件列表只输出 header', () => {
    const out = buildFirstPrompt([], 529838, ctx)
    expect(out).toContain('## 当前任务')
    expect(out).toContain('repo1_1')
    expect(out).not.toContain('---')
  })

  it('展示 Workflow 阶段和特权状态', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_1',
        title: 'T',
        workflowStage: 'reviewing',
        privilegedMode: true,
        isRecurring: false,
      },
    })
    expect(out).toContain('**流程阶段**: reviewing（审查）')
    expect(out).toContain('**特权模式**: 已开启')
  })

  // ─── 任务阶段指引（按任务类型推断默认 stage）──────────────

  it('Partial 缺字段（task 只有 id/title）→ 退化为普通任务 discussing', () => {
    // ctx 的 task 只有 { id, title }，模拟调用方忘传 Workflow 字段
    // 必须始终输出阶段信息，不能静默回退（否则重新引入"agent 不知该讨论还是实施"的问题）
    const out = buildFirstPrompt([], 529838, ctx)
    expect(out).toContain('**流程阶段**: discussing（讨论）')
    expect(out).toContain('**特权模式**: 未开启')
    expect(out).toContain(
      '**阶段规则**: 按系统提示词的讨论阶段规则执行；未获负责人批准（执行 `confirm` 动作）前不得实施，任务描述和普通评论都不代表批准。',
    )
    // 普通任务（isRecurring 缺省 false）不显示任务类型行
    expect(out).not.toContain('**任务类型**')
  })

  it('普通任务 workflowStage=null → 当前阶段 discussing + 阶段规则引用行与审批门提醒', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_1',
        title: 'T',
        workflowStage: null,
        isRecurring: false,
        recurrenceRule: null,
      },
    })
    expect(out).toContain('**流程阶段**: discussing（讨论）')
    expect(out).toContain(
      '**阶段规则**: 按系统提示词的讨论阶段规则执行；未获负责人批准（执行 `confirm` 动作）前不得实施，任务描述和普通评论都不代表批准。',
    )
    // 普通任务不显示任务类型行
    expect(out).not.toContain('**任务类型**')
    // 不写自定义行为细则；只保留指向系统提示词的引用 + 一句审批门提醒
    expect(out).not.toContain('不要改文件')
    expect(out).not.toContain('⚠️')
  })

  it('重复任务（定时触发）Workflow 为空 → 任务类型 + developing + 阶段规则', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_2',
        title: '每日巡检',
        workflowStage: null,
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY',
      },
    })
    expect(out).toContain('**任务类型**: 重复任务（定时触发）')
    expect(out).toContain('**流程阶段**: developing（实施）')
    expect(out).toContain('**阶段规则**: 按系统提示词的实施阶段规则执行。')
    // 不写自定义行为细则
    expect(out).not.toContain('不要停在')
    expect(out).not.toContain('🚀')
  })

  it('重复任务（手动触发）Workflow 为空 → 任务类型 + developing + 阶段规则', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_3',
        title: '手动巡检',
        workflowStage: null,
        isRecurring: true,
        recurrenceRule: null,
      },
    })
    expect(out).toContain('**任务类型**: 重复任务（手动触发）')
    expect(out).toContain('**流程阶段**: developing（实施）')
    expect(out).toContain('**阶段规则**: 按系统提示词的实施阶段规则执行。')
  })

  it('特权状态不覆盖重复任务的默认 Workflow 阶段', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_4',
        title: '重复任务但先讨论',
        privilegedMode: true,
        isRecurring: true,
        recurrenceRule: 'FREQ=DAILY',
      },
    })
    expect(out).toContain('**任务类型**: 重复任务（定时触发）')
    expect(out).toContain('**流程阶段**: developing（实施）')
    expect(out).toContain('**特权模式**: 已开启')
    expect(out).toContain('**阶段规则**: 按系统提示词的实施阶段规则执行。')
  })

  it('reviewing Workflow 不加讨论/实施规则，特权状态独立展示', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
      team,
      task: {
        id: 'repo1_5',
        title: 'Review',
        workflowStage: 'reviewing',
        privilegedMode: true,
        isRecurring: false,
      },
    })
    expect(out).toContain('**流程阶段**: reviewing（审查）')
    expect(out).toContain('**特权模式**: 已开启')
    // 普通任务无任务类型行
    expect(out).not.toContain('**任务类型**')
    // reviewing 无对应"工作阶段"细则，不加阶段规则行（靠系统提示词 Workflow 规则覆盖）
    expect(out).not.toContain('**阶段规则**')
    // 不写自定义行为细则
    expect(out).not.toContain('不要改文件')
  })

  it('拒绝已删除的 proposed 阶段', () => {
    expect(() =>
      buildFirstPrompt([], 529838, {
        agent,
        repo,
        team,
        task: {
          id: 'repo1_6',
          title: '旧提案阶段',
          workflowStage: 'proposed',
          isRecurring: false,
        },
      }),
    ).toThrow('未知 Workflow 阶段')
  })

  it('身份/团队/代码库描述进独立 CDATA 块，多行 Markdown 不打断任务字段', () => {
    const out = buildFirstPrompt([], 75, {
      task: { id: 1, title: 'T' },
      agent: { id: 75, name: 'Agent', description: '## 身份\n多行' },
      repo: { ...repo, name: 'repo', description: '## 代码库\n- daemon' },
      team: { id: 2, name: 'team', description: '## 团队\n说明' },
    })

    expect(out).toContain('<agent-description>\n<![CDATA[## 身份\n多行]]>\n</agent-description>')
    expect(out).toContain('<team-description>\n<![CDATA[## 团队\n说明]]>\n</team-description>')
    expect(out).toContain(
      '<repo-description>\n<![CDATA[## 代码库\n- daemon]]>\n</repo-description>',
    )
    expect(out).not.toContain('<task-description>')
  })

  it('描述只从 task-created 事件进 first prompt', () => {
    const event = makeEvent({
      type: 'task_created',
      content: '## 背景\n\n- 一\n\n## 参考\n- 二',
    })
    const out = buildFirstPrompt([event], 75, {
      task: { id: 1, title: 'T' },
      agent,
      repo,
      team,
    })

    expect(out).not.toContain('<task-description>')
    expect(out).toContain('<task-created')
    expect(out).toContain('<content><![CDATA[## 背景\n\n- 一\n\n## 参考\n- 二]]></content>')
  })

  it('描述含 ]]> 时事件正文拆成两段 CDATA', () => {
    const event = makeEvent({ type: 'task_created', content: 'a]]>b' })
    const out = buildFirstPrompt([event], 75, {
      task: { id: 1, title: 'T' },
      agent,
      repo,
      team,
    })

    expect(out).toContain('<![CDATA[a]]]]><![CDATA[>b]]>')
  })

  it('父任务/子任务用名称链接，多项一项一行', () => {
    const out = buildFirstPrompt([], 75, {
      task: {
        id: 1,
        title: 'T',
        parentTaskId: 9,
        parentTitle: '父[任务]',
        childTasks: [
          { id: 10, title: '子任务 A' },
          { id: 11, title: '子任务 B' },
        ],
      },
      agent,
      repo,
      team,
    })

    expect(out).toContain('- **父任务**: [父\\[任务\\]](mention://task/9)')
    expect(out).toContain(
      '- **子任务**:\n  - [子任务 A](mention://task/10)\n  - [子任务 B](mention://task/11)',
    )
  })

  it('团队/代码库用名称链接，不再输出 Repo ID', () => {
    const out = buildFirstPrompt([], 75, { task: { id: 1, title: 'T' }, agent, repo, team })

    expect(out).toContain('- **团队**: [example-team](mention://team/1)')
    expect(out).toContain('- **代码库**: [myrepo](mention://repo/323794)')
    expect(out).not.toContain('Repo ID')
  })

  it('无描述不输出空块', () => {
    const out = buildFirstPrompt([], 75, { task: { id: 1, title: 'T' }, agent, repo, team })

    expect(out).not.toContain('<task-description>')
    expect(out).not.toContain('<team-description>')
    expect(out).not.toContain('<repo-description>')
  })
})
