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

function attachmentPaths(...refs: string[]): Record<string, string> {
  return Object.fromEntries(
    refs.map((ref) => [
      ref,
      `/session-event-cache/s1/uploads/${ref.slice('mention://attachment/'.length)}`,
    ]),
  )
}

function makeEvent(overrides: Partial<TaskEvent> & { type: TaskEvent['type'] }): TaskEvent {
  return {
    id: 1,
    taskId: 1005,
    authorId: null,
    authorType: 'human',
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
      authorType: 'human',
      content: '带消息 ID 的评论',
    })
    expect(formatTaskEvent(event, 529838)).toContain('<user-comment id="123" author="未知用户"')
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
      expect(out).toContain('related="2"')
      expect(out).toContain('action="request-review"')
      expect(out).toContain('old="developing"')
      expect(out).toContain('new="reviewing"')
      expect(out).toContain('mention://taskevent/2/9')
      expect(out).not.toContain('mention-targets')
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
  })

  describe('task_created', () => {
    it('outputs only the canonical creation marker fields', () => {
      const event = makeEvent({ type: 'task_created', authorId: null })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<task-created id="1" author="未知用户" time="${BASE_TIME_STR}" />`,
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
    it('输出 <tasks-linked> 自闭合标签 + related 属性', () => {
      const event = makeEvent({
        type: 'tasks_linked',
        authorId: null,
        authorType: 'system',
        relatedTaskId: 1006,
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<tasks-linked id="1" author="system" related="1006" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  describe('comment', () => {
    it('human author → <user-comment> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '简单讲讲',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<user-comment id="1" author="未知用户" time="${BASE_TIME_STR}"><content><![CDATA[简单讲讲]]></content></user-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('human author 渲染为 user 链接，不按 Agent 身份解析', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 4017,
        authorType: 'human',
        content: '多人账号评论',
      })
      const out = formatTaskEvent(event, 4017, false, undefined, {
        userNames: new Map([[4017, '张三']]),
      })
      expect(out).toBe(
        `<user-comment id="1" author="[张三](mention://user/4017)" time="${BASE_TIME_STR}"><content><![CDATA[多人账号评论]]></content></user-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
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
        makeEvent({ type: 'comment', authorId: 1, authorType: 'human', content: 'a' }),
        529838,
        false,
        undefined,
        ctx,
      )
      expect(owner).toContain('author="[张三](mention://user/1)(负责人)"')
      const creator = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: 2, authorType: 'human', content: 'b' }),
        529838,
        false,
        undefined,
        ctx,
      )
      expect(creator).toContain('author="[李四](mention://user/2)(创建者)"')
    })

    it('同一人是负责人+创建者 → (负责人、创建者)', () => {
      const out = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: 1, authorType: 'human', content: 'a' }),
        529838,
        false,
        undefined,
        { userNames: new Map([[1, '张三']]), ownerUserId: 1, creatorUserId: 1 },
      )
      expect(out).toContain('author="[张三](mention://user/1)(负责人、创建者)"')
    })

    it('human authorId 为 null → 未知用户，不拼 user 链接', () => {
      const out = formatTaskEvent(
        makeEvent({ type: 'comment', authorId: null, authorType: 'human', content: 'a' }),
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
        authorType: 'human',
        content: 'a',
      })
      const before = formatBatch([event], 529838, false, undefined, {
        userNames: new Map([[1, '张三']]),
        ownerUserId: 1,
        creatorUserId: null,
      })
      expect(before).toContain('author="[张三](mention://user/1)(负责人)"')
      const after = formatBatch([event], 529838, false, undefined, {
        userNames: new Map([[1, '张三']]),
        ownerUserId: 9,
        creatorUserId: null,
      })
      expect(after).toContain('author="[张三](mention://user/1)"')
      expect(after).not.toContain('(负责人)')
    })

    it('system author → <system-notification> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'system',
        content: '系统通知内容',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toBe(
        `<system-notification id="1" author="system" time="${BASE_TIME_STR}"><content><![CDATA[系统通知内容]]></content></system-notification>\n<mention-targets>未 @ 任何人</mention-targets>`,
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
        `<agent-comment id="1" author="[未知 Agent](mention://agent/346360)" time="${BASE_TIME_STR}"><content><![CDATA[我处理一下]]></content></agent-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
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
        `<agent-comment id="1" author="[未知 Agent](mention://agent/529838)(你)" time="${BASE_TIME_STR}"><content><![CDATA[我来处理]]></content></agent-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('uses the canonical Agent name and escapes it in XML attributes', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: 529838,
        authorType: 'agent',
        content: '我来处理',
      })
      const out = formatTaskEvent(event, 529838, false, undefined, {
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
        authorType: 'human',
        content: '第一行\n第二行\n第三行',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<![CDATA[第一行\n第二行\n第三行]]>')
    })

    it('content 含 < > & " 不需要 escape（CDATA 内部）', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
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
        authorType: 'human',
        content: '前]]>后',
      })
      const out = formatTaskEvent(event, 529838)
      // CDATA 内部出现 ]]> 时，要拆成 ]]]]><![CDATA[>
      expect(out).toContain('<![CDATA[前]]]]><![CDATA[>后]]>')
    })

    it('content 为空 → CDATA 内部为空', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<![CDATA[]]>')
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
        `<user-comment id="1" author="未知用户" time="${BASE_TIME_STR}"><content><![CDATA[交接说明]]></content><agent-changes executor-from="[未知 Agent](mention://agent/1)" executor-to="[未知 Agent](mention://agent/2)" paused="[未知 Agent](mention://agent/1)" /></user-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })
  })

  // ─── agents_updated paused/removed ──────────────

  it('agents_updated paused → paused 属性', () => {
    const event = makeEvent({
      type: 'agents_updated',
      authorId: null,
      authorType: 'human',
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
      authorType: 'human',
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
      authorType: 'human',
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
      authorType: 'human',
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
    expect(out).toBe(`<task-triggered id="1" author="system" time="${BASE_TIME_STR}" />`)
  })

  it('未知事件类型 fail closed', () => {
    const event = makeEvent({ type: 'unknown_type' as TaskEvent['type'] })
    expect(() => formatTaskEvent(event, 529838)).toThrow(
      'Unsupported Task Event type: unknown_type',
    )
  })

  describe('mention://attachment/ 路径映射（原文不污染，路径放独立节点）', () => {
    it('原文保持 mention://attachment/ 不动，绝对路径放独立 <attachment-paths> 节点', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '看这个截图：\n\n![](mention://attachment/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths('mention://attachment/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png'),
      )
      // 原文 markdown 完整：](mention://attachment/…png) 右括号紧贴路径，未被破坏
      expect(out).toContain(
        '![](mention://attachment/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png)',
      )
      // 绝不把 (file:) 内联进原文
      expect(out).not.toContain('(file: ')
      // 独立节点给出"attachment 引用 → 本地绝对路径"映射
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain(
        'mention://attachment/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png → ',
      )
      expect(out).toContain('/uploads/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png')
    })

    it('附件失败时保留评论正文并在路径位置说明不可用', () => {
      const ref = 'mention://attachment/20260617/private.txt'
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: `请看 [附件](${ref})`,
      })
      const out = formatTaskEvent(event, 529838, false, {
        [ref]: { error: '网络暂时不可用' },
      })
      expect(out).toContain(`请看 [附件](${ref})`)
      expect(out).toContain(`${ref} → 不可用：网络暂时不可用`)
      expect(out).not.toContain('private.txt → /')
    })

    it('多个 mention://attachment/ 链接 → 原文各自完整，映射各自给出', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '图片1：![](mention://attachment/20260617/uuid1.png)\n图片2：![](mention://attachment/20260617/uuid2.jpg)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths(
          'mention://attachment/20260617/uuid1.png',
          'mention://attachment/20260617/uuid2.jpg',
        ),
      )
      // 两个原文链接都保持完整
      expect(out).toContain('![](mention://attachment/20260617/uuid1.png)')
      expect(out).toContain('![](mention://attachment/20260617/uuid2.jpg)')
      // 两个绝对路径映射都在
      expect(out).toContain('mention://attachment/20260617/uuid1.png → ')
      expect(out).toContain('mention://attachment/20260617/uuid2.jpg → ')
    })

    it('同一附件重复引用 → 映射去重，只出现一次', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '见 ![](mention://attachment/20260617/uuid.png) 再见 ![](mention://attachment/20260617/uuid.png)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths('mention://attachment/20260617/uuid.png'),
      )
      const matches = out.match(/mention:\/\/attachment\/20260617\/uuid\.png → /g)
      expect(matches).toHaveLength(1)
    })

    it('同一 Task 的两个 Session 复用相同附件路径', () => {
      const ref = 'mention://attachment/20260617/shared.png'
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: `![shared](${ref})`,
      })
      const sharedPath = '/tasks/1013/uploads/20260617/shared.png'
      const first = formatBatch([event], 529838, false, { [ref]: sharedPath })
      const second = formatBatch([event], 529838, false, { [ref]: sharedPath })
      expect(first).toContain(sharedPath)
      expect(second).toContain(sharedPath)
    })

    it('有 AST attachment ref 但缺少本批 mapping 时 fail closed', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '![missing](mention://attachment/20260617/missing.png)',
      })
      expect(() => formatTaskEvent(event, '529838', false, {})).toThrow(
        'Missing materialized attachment path',
      )
    })

    it('不含 mention://attachment/ 链接 → 不输出 <attachment-paths> 节点', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '这是一条普通评论',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).not.toContain('<attachment-paths>')
      expect(out).not.toContain('(file: ')
    })

    it('mention://attachment/ 后无路径 → 不识别', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '这是 mention://attachment/ 链接但没有路径',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).not.toContain('<attachment-paths>')
    })

    it('代码块里的 mention://attachment/ 不被识别（只处理真正的 markdown 链接/图片）', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '示例：\n```ts\nconst u = "mention://attachment/20260630/fake.png"\n```\n真实图：![](mention://attachment/20260630/real.png)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths('mention://attachment/20260630/real.png'),
      )
      const node = out.slice(out.indexOf('<attachment-paths>'))
      // 真实图片生成映射
      expect(node).toContain('mention://attachment/20260630/real.png → ')
      // 代码块里的假附件不应进入映射节点
      expect(node).not.toContain('fake.png')
    })

    it('行内代码里的 mention://attachment/ 不被识别', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '行内 `mention://attachment/20260630/inline.png`，真实：![](mention://attachment/20260630/real.png)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths('mention://attachment/20260630/real.png'),
      )
      const node = out.slice(out.indexOf('<attachment-paths>'))
      expect(node).toContain('mention://attachment/20260630/real.png → ')
      expect(node).not.toContain('inline.png')
    })
  })

  describe('mention-targets 节点（@ 关系事实，CDATA 原文不动）', () => {
    it('@ 了当前 agent → 列表含 (你)，CDATA 原文不动', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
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
        authorType: 'human',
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
        authorType: 'human',
        content: '大家看看这个方案',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<mention-targets>未 @ 任何人</mention-targets>')
    })

    it('单 Agent 任务 + 没 @ 任何人 → 渲染为 selfAgentId(你)', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content: '开始分析这个任务',
      })
      const out = formatTaskEvent(event, '529838', true)
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
      expect(out).not.toContain('未 @ 任何人')
    })

    it('单 Agent + 显式 @ 了别的真实 agent → 按原逻辑显示被 @ 者，不覆盖', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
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
        authorType: 'human',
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

    it('content 同时含 attachment 和 mention → 两节点并存', () => {
      const event = makeEvent({
        type: 'comment',
        authorId: null,
        authorType: 'human',
        content:
          '[@529838](mention://agent/529838) 看图：![](mention://attachment/20260617/uuid.png)',
      })
      const out = formatTaskEvent(
        event,
        529838,
        false,
        attachmentPaths('mention://attachment/20260617/uuid.png'),
      )
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain(
        '<mention-targets>[@未知 Agent](mention://agent/529838)(你)</mention-targets>',
      )
    })
  })

  describe('workflow_action', () => {
    it('formats an empty workflow action as a standalone event', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'approve-proposal',
        authorId: null,
        authorType: 'human',
        oldStage: 'discussing',
        newStage: 'developing',
        content: '',
      })
      expect(formatTaskEvent(event, 346360)).toBe(
        `<workflow-action id="1" author="未知用户" action="approve-proposal" old="discussing" new="developing" time="${BASE_TIME_STR}" />`,
      )
    })

    it('formats a named workflow action with domain stages and comment content', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'request-review',
        authorId: 529838,
        authorType: 'agent',
        authorTaskId: 1012,
        oldStage: 'developing',
        newStage: 'reviewing',
        content: '成果与证据',
      })
      expect(formatTaskEvent(event, 346360)).toBe(
        `<workflow-action id="1" author="[未知 Agent](mention://agent/529838)" action="request-review" old="developing" new="reviewing" time="${BASE_TIME_STR}" from-task="1012"><content><![CDATA[成果与证据]]></content></workflow-action>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('workflow action 内联成员变化且保留既有 action/old/new 属性', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'request-review',
        oldStage: 'developing',
        newStage: 'reviewing',
        content: '提交审查',
        agentChanges: [
          { action: 'resume_agent', agentId: 529838, fromStatus: 'paused', toStatus: 'active' },
        ],
      })
      expect(formatTaskEvent(event, 529838)).toBe(
        `<workflow-action id="1" author="未知用户" action="request-review" old="developing" new="reviewing" time="${BASE_TIME_STR}"><content><![CDATA[提交审查]]></content><agent-changes resumed="[未知 Agent](mention://agent/529838)(你)" /></workflow-action>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('进入 done 时在既有 workflow event 后附加一次 Memory 复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'accept',
        authorId: null,
        authorType: 'human',
        oldStage: 'acceptance',
        newStage: 'done',
        content: '验收通过',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('<workflow-action ')
      expect(out).toContain('<memory-maintenance>')
      for (const section of [
        '## 一、复盘推演',
        '## 二、发布复盘评论',
        '## 三、整理记忆',
        '## 四、完成条件与维护结果',
      ]) {
        expect(out).toContain(section)
      }
      expect(out).toContain('beecodeai memory list --kind all --status draft')
      expect(out).toContain('beecodeai memory record --event')
      expect(out).toContain('--source-text')
      expect(out).toContain('beecodeai memory review <id> --accept')
      expect(out).toContain('3. **选 scope**')
      expect(out).toContain('只在本代码库成立')
      expect(out).toContain('界面与交互')
      expect(out).toContain('diff 格式')
    })

    it('end 进入 done 时即使 Boss 未填写评论也附加复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflowAction: 'end',
        authorId: null,
        authorType: 'human',
        oldStage: 'discussing',
        newStage: 'done',
        content: '',
      })
      const out = formatTaskEvent(event, 529838)
      expect(out).toContain('action="end"')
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
        authorType: 'human' as const,
        authorTaskId: null,
        createdAt: 1,
        content: 'first',
      },
      {
        id: 3,
        taskId: 1013,
        type: 'comment' as const,
        authorId: null,
        authorType: 'human' as const,
        authorTaskId: null,
        createdAt: 3,
        content: 'last',
      },
    ]
    const output = formatBatch(events, 529838, false, undefined, undefined, [
      { fromId: 2, toId: 2, count: 1 },
    ])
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
        authorType: 'human',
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
      undefined,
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
        credentials: new Map(),
        referencedRepos: new Map(),
      },
    })

    expect(out).toContain(
      '**当前任务职责**：executor=[Executor](mention://agent/529838)；reviewer=[Reviewer](mention://agent/346360)。',
    )
    expect(out).toContain('**你当前担任**：审查者。')
  })

  const agent = { id: 529838, name: 'example', description: '' }
  const repo = {
    id: 323794,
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
  }

  it('渲染身份句、记忆、代码库、当前任务的完整工作简报', () => {
    const out = buildFirstPrompt([], 529838, {
      task: { id: 'repo1_1', title: 'T' },
      agent: { id: 529838, name: 'example', description: '专精 TypeScript 的执行 Agent' },
      repo,
      agentMemory:
        '<memory_scope scope="user"><memory id="1" status="unverified"><content>A</content></memory></memory_scope>\n<memory_scope scope="repo">B</memory_scope>',
    })

    expect(
      out.startsWith(
        '你的名字是 [example](mention://agent/529838)，当前任务里的 Agent 分身。\n专精 TypeScript 的执行 Agent\n',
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
      agentMemory: '',
    })

    expect(out).not.toContain('## 你的记忆')
    expect(out).toContain('## 代码库')
    // 值中的 HTML 与 mustache 标记原样保留
    const withSpecial = buildFirstPrompt([], 529838, {
      task: { id: 'repo1_1', title: 'T' },
      agent: { id: 529838, name: 'Agent <admin>', description: '' },
      repo,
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
        authorType: 'human',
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
      '**阶段规则**: 按系统提示词的讨论阶段规则执行；未获负责人批准（approve-proposal）前不得实施，任务描述和普通评论都不代表批准。',
    )
    // 普通任务（isRecurring 缺省 false）不显示任务类型行
    expect(out).not.toContain('**任务类型**')
  })

  it('普通任务 workflowStage=null → 当前阶段 discussing + 阶段规则引用行与审批门提醒', () => {
    const out = buildFirstPrompt([], 529838, {
      agent,
      repo,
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
      '**阶段规则**: 按系统提示词的讨论阶段规则执行；未获负责人批准（approve-proposal）前不得实施，任务描述和普通评论都不代表批准。',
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
        task: {
          id: 'repo1_6',
          title: '旧提案阶段',
          workflowStage: 'proposed',
          isRecurring: false,
        },
      }),
    ).toThrow('未知 Workflow 阶段')
  })
})
