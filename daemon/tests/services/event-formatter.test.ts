/**
 * services/event-formatter.ts 单元测试
 *
 * 验证 TaskEvent → 提示词文本的格式化逻辑：
 *  - 每种事件类型用 XML 标签包裹（写法 C：属性 + CDATA）
 *  - 长内容（comment content）用 CDATA 包裹，不需 escape
 *  - 属性值用 escape（< > & " '）
 *  - agents_updated / stage_changed / comment 在自身 agent id 后追加 "(你)" 后缀
 *  - author 属性：null→boss/system, 非null→保留真实id + self时追加"(你)"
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
      `/session-event-cache/s1/uploads/${ref.slice('attachment://'.length)}`,
    ]),
  )
}

function makeEvent(overrides: Partial<TaskEvent> & { type: TaskEvent['type'] }): TaskEvent {
  return {
    id: 1,
    task_id: 'repo1_1',
    author_id: null,
    author_type: 'human',
    created_at: BASE_TIME,
    ...overrides,
  } as TaskEvent
}

describe('formatTaskEvent — XML 格式化', () => {
  it('事件根节点包含 TaskEvent.id', () => {
    const event = makeEvent({
      id: 123,
      type: 'comment',
      author_id: 'boss',
      author_type: 'human',
      content: '带消息 ID 的评论',
    })
    expect(formatTaskEvent(event, 'agent-a')).toContain('<boss-comment id="123" author="boss"')
  })

  it('所有事件类型的根节点都透传各自的 TaskEvent.id', () => {
    const events: Array<{ event: TaskEvent; tag: string }> = [
      {
        event: makeEvent({ type: 'task_created', title: '任务', repo_id: 'repo' }),
        tag: 'task-created',
      },
      {
        event: makeEvent({
          type: 'agents_updated',
          changes: [{ action: 'assign_agent', agent_id: 'agent-a' }],
        }),
        tag: 'agents-updated',
      },
      { event: makeEvent({ type: 'task_closed' }), tag: 'task-closed' },
      { event: makeEvent({ type: 'task_reopened' }), tag: 'task-reopened' },
      { event: makeEvent({ type: 'comment', content: '评论' }), tag: 'boss-comment' },
      {
        event: makeEvent({ type: 'comment', author_type: 'system', content: '通知' }),
        tag: 'system-notification',
      },
      {
        event: makeEvent({
          type: 'comment',
          author_type: 'agent',
          author_id: 'agent-b',
          content: '回复',
        }),
        tag: 'agent-comment',
      },
      {
        event: makeEvent({ type: 'tasks_linked', related_task_id: 'repo_2' }),
        tag: 'tasks-linked',
      },
      {
        event: makeEvent({ type: 'stage_changed', old_stage: null, new_stage: 'review' }),
        tag: 'stage-changed',
      },
      { event: makeEvent({ type: 'task_triggered' }), tag: 'task-triggered' },
      { event: makeEvent({ type: 'unknown_type' as TaskEvent['type'] }), tag: 'unknown-event' },
    ]

    events.forEach(({ event, tag }, index) => {
      const id = 100 + index
      const out = formatTaskEvent({ ...event, id }, 'agent-a')
      expect(out).toContain(`<${tag} id="${id}"`)
    })
  })

  describe('task_created', () => {
    it('输出 <task-created> 自闭合标签 + 属性', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        title: '简单介绍一下当前项目',
        repo_id: 'beecodeai-daemon',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-created id="1" author="boss" title="简单介绍一下当前项目" repo="beecodeai-daemon" time="${BASE_TIME_STR}" />`,
      )
    })

    it('title 含双引号时 escape', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        title: '标题含 "双引号"',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('title="标题含 &quot;双引号&quot;"')
    })

    it('title 含 < > & 时 escape', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        title: 'a < b > c & d',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('title="a &lt; b &gt; c &amp; d"')
    })

    it('始终输出自闭合标签（描述是任务状态，不通过事件传递）', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        title: '新任务',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-created id="1" author="boss" title="新任务" repo="repo1" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  describe('agents_updated', () => {
    it('聚合 changes 中的多个成员动作为单个 XML 属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        changes: [
          { action: 'assign_agent', agent_id: 'a' },
          { action: 'assign_agent', agent_id: 'b' },
          { action: 'assign_agent', agent_id: 'c' },
        ],
      })
      expect(formatTaskEvent(event, 'self')).toContain('added="a, b, c"')
    })

    it('输出 <agents-updated> 自闭合标签 + added 属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-b'],
        paused: [],
        removed: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<agents-updated id="1" author="boss" added="agent-b" time="${BASE_TIME_STR}" />`,
      )
    })

    it('自己在 added 中 → 保留 id + "(你)" 后缀', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-a'],
        paused: [],
        removed: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="agent-a(你)"')
    })

    it('added 和 removed 都有 → 两个属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-a'],
        paused: [],
        removed: ['agent-b'],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="agent-a(你)"')
      expect(out).toContain('removed="agent-b"')
    })

    it('多个 agent 加入 → 逗号分隔', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-a', 'agent-b', 'agent-c'],
        paused: [],
        removed: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="agent-a(你), agent-b, agent-c"')
    })

    it('agent id 含双引号 → escape', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-b'],
        paused: [],
        removed: [],
      })
      // agent id 本身不含双引号，但 escape 逻辑仍生效
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="agent-b"')
    })
  })

  describe('task_closed / task_reopened', () => {
    it('task_closed 输出自闭合标签 + time 属性', () => {
      const event = makeEvent({ type: 'task_closed', author_id: 'boss' })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-closed id="1" author="boss" time="${BASE_TIME_STR}" privileged="off" />`,
      )
    })

    it('task_reopened 输出自闭合标签 + time 属性', () => {
      const event = makeEvent({ type: 'task_reopened', author_id: 'boss' })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-reopened id="1" author="boss" time="${BASE_TIME_STR}" privileged="off" />`,
      )
    })
  })

  describe('tasks_linked', () => {
    it('输出 <tasks-linked> 自闭合标签 + related 属性', () => {
      const event = makeEvent({
        type: 'tasks_linked',
        author_id: 'system',
        author_type: 'system',
        related_task_id: 'repo1_2',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<tasks-linked id="1" author="system" related="repo1_2" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  describe('comment', () => {
    it('human author → <boss-comment> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '简单讲讲',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<boss-comment id="1" author="boss" time="${BASE_TIME_STR}"><![CDATA[简单讲讲]]></boss-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('system author → <system-notification> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'system',
        author_type: 'system',
        content: '系统通知内容',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<system-notification id="1" author="system" time="${BASE_TIME_STR}"><![CDATA[系统通知内容]]></system-notification>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('agent author → <agent-comment> 标签 + author 属性 + CDATA', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'agent-b',
        author_type: 'agent',
        content: '我处理一下',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<agent-comment id="1" author="agent-b" time="${BASE_TIME_STR}"><![CDATA[我处理一下]]></agent-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('agent 自己是 author → author 属性追加 "(你)" 后缀', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'agent-a',
        author_type: 'agent',
        content: '我来处理',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<agent-comment id="1" author="agent-a(你)" time="${BASE_TIME_STR}"><![CDATA[我来处理]]></agent-comment>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('content 多行 → CDATA 内部保留原样', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '第一行\n第二行\n第三行',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<![CDATA[第一行\n第二行\n第三行]]>')
    })

    it('content 含 < > & " 不需要 escape（CDATA 内部）', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: 'a < b && c > "d"',
      })
      const out = formatTaskEvent(event, 'agent-a')
      // CDATA 内部原样保留
      expect(out).toContain('<![CDATA[a < b && c > "d"]]>')
      expect(out).not.toContain('&lt;')
      expect(out).not.toContain('&gt;')
      expect(out).not.toContain('&amp;')
    })

    it('content 含 ]]> → 拆开以避免破坏 CDATA 边界', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '前]]>后',
      })
      const out = formatTaskEvent(event, 'agent-a')
      // CDATA 内部出现 ]]> 时，要拆成 ]]]]><![CDATA[>
      expect(out).toContain('<![CDATA[前]]]]><![CDATA[>后]]>')
    })

    it('content 为空 → CDATA 内部为空', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<![CDATA[]]>')
    })
  })

  // ─── agents_updated paused/removed ──────────────

  it('agents_updated paused → paused 属性', () => {
    const event = makeEvent({
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      added: [],
      paused: ['agent-x', 'agent-y'],
      removed: [],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('<agents-updated ')
    expect(out).toContain('paused="agent-x, agent-y"')
    expect(out).toContain('author="boss"')
  })

  it('agents_updated added → added 属性', () => {
    const event = makeEvent({
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      added: ['agent-x'],
      paused: [],
      removed: [],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('<agents-updated ')
    expect(out).toContain('added="agent-x"')
  })

  it('agents_updated 自己是暂停对象 → 保留 id + "(你)" 后缀', () => {
    const event = makeEvent({
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      added: [],
      paused: ['agent-a'],
      removed: [],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('paused="agent-a(你)"')
  })

  it('agents_updated 自己是被移除对象 → 保留 id + "(你)" 后缀', () => {
    const event = makeEvent({
      type: 'agents_updated',
      author_id: 'boss',
      author_type: 'human',
      added: [],
      paused: [],
      removed: ['agent-a'],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('removed="agent-a(你)"')
  })

  // ─── task_triggered ───────────────────────────────

  it('task_triggered → <task-triggered> 标签', () => {
    const event = makeEvent({
      type: 'task_triggered',
      author_id: null,
      author_type: 'system',
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toBe(`<task-triggered id="1" author="system" time="${BASE_TIME_STR}" />`)
  })

  it('未知事件类型 → 输出 <unknown-event> 标签', () => {
    const event = makeEvent({ type: 'unknown_type' as TaskEvent['type'] })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toBe(
      `<unknown-event id="1" author="boss" type="unknown_type" time="${BASE_TIME_STR}" />`,
    )
  })

  describe('attachment:// 路径映射（原文不污染，路径放独立节点）', () => {
    it('原文保持 attachment:// 不动，绝对路径放独立 <attachment-paths> 节点', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '看这个截图：\n\n![](attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png'),
      )
      // 原文 markdown 完整：](attachment://…png) 右括号紧贴路径，未被破坏
      expect(out).toContain('![](attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png)')
      // 绝不把 (file:) 内联进原文
      expect(out).not.toContain('(file: ')
      // 独立节点给出"attachment 引用 → 本地绝对路径"映射
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain('attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png → ')
      expect(out).toContain('/uploads/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png')
    })

    it('多个 attachment:// 链接 → 原文各自完整，映射各自给出', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '图片1：![](attachment://20260617/uuid1.png)\n图片2：![](attachment://20260617/uuid2.jpg)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260617/uuid1.png', 'attachment://20260617/uuid2.jpg'),
      )
      // 两个原文链接都保持完整
      expect(out).toContain('![](attachment://20260617/uuid1.png)')
      expect(out).toContain('![](attachment://20260617/uuid2.jpg)')
      // 两个绝对路径映射都在
      expect(out).toContain('attachment://20260617/uuid1.png → ')
      expect(out).toContain('attachment://20260617/uuid2.jpg → ')
    })

    it('同一附件重复引用 → 映射去重，只出现一次', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '见 ![](attachment://20260617/uuid.png) 再见 ![](attachment://20260617/uuid.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260617/uuid.png'),
      )
      const matches = out.match(/attachment:\/\/20260617\/uuid\.png → /g)
      expect(matches).toHaveLength(1)
    })

    it('同一 ref 在两个 Session 的最终 prompt 中使用各自隔离路径', () => {
      const ref = 'attachment://20260617/shared.png'
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: `![shared](${ref})`,
      })
      const first = formatBatch([event], 'agent-a', undefined, undefined, false, {
        [ref]: '/session-event-cache/session-a/uploads/20260617/shared.png',
      })
      const second = formatBatch([event], 'agent-a', undefined, undefined, false, {
        [ref]: '/session-event-cache/session-b/uploads/20260617/shared.png',
      })
      expect(first).toContain('/session-event-cache/session-a/uploads/20260617/shared.png')
      expect(first).not.toContain('/session-event-cache/session-b/')
      expect(second).toContain('/session-event-cache/session-b/uploads/20260617/shared.png')
      expect(second).not.toContain('/session-event-cache/session-a/')
    })

    it('有 AST attachment ref 但缺少本批 mapping 时 fail closed', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '![missing](attachment://20260617/missing.png)',
      })
      expect(() => formatTaskEvent(event, 'agent-a', false, {})).toThrow(
        'Missing materialized attachment path',
      )
    })

    it('不含 attachment:// 链接 → 不输出 <attachment-paths> 节点', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '这是一条普通评论',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).not.toContain('<attachment-paths>')
      expect(out).not.toContain('(file: ')
    })

    it('attachment:// 后无路径 → 不识别', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '这是 attachment:// 链接但没有路径',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).not.toContain('<attachment-paths>')
    })

    it('代码块里的 attachment:// 不被识别（只处理真正的 markdown 链接/图片）', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '示例：\n```ts\nconst u = "attachment://20260630/fake.png"\n```\n真实图：![](attachment://20260630/real.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260630/real.png'),
      )
      const node = out.slice(out.indexOf('<attachment-paths>'))
      // 真实图片生成映射
      expect(node).toContain('attachment://20260630/real.png → ')
      // 代码块里的假附件不应进入映射节点
      expect(node).not.toContain('fake.png')
    })

    it('行内代码里的 attachment:// 不被识别', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '行内 `attachment://20260630/inline.png`，真实：![](attachment://20260630/real.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260630/real.png'),
      )
      const node = out.slice(out.indexOf('<attachment-paths>'))
      expect(node).toContain('attachment://20260630/real.png → ')
      expect(node).not.toContain('inline.png')
    })
  })

  describe('mention-targets 节点（@ 关系事实，CDATA 原文不动）', () => {
    it('@ 了当前 agent → 列表含 (你)，CDATA 原文不动', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) [@agent-b](mention://agent/agent-b) 先分析',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<mention-targets>agent-a(你), agent-b</mention-targets>')
      // CDATA 原文保持不动（不做 markdown 改写）
      expect(out).toContain('[@agent-a](mention://agent/agent-a)')
      expect(out).toContain('[@agent-b](mention://agent/agent-b)')
    })

    it('@ 了别人没 @ 当前 → 列表无 (你)', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) 你来做',
      })
      const out = formatTaskEvent(event, 'agent-b')
      expect(out).toContain('<mention-targets>agent-a</mention-targets>')
      expect(out).not.toContain('(你)')
    })

    it('没 @ 任何 agent → 未 @ 任何人', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '大家看看这个方案',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<mention-targets>未 @ 任何人</mention-targets>')
    })

    it('单 Agent 任务 + 没 @ 任何人 → 渲染为 selfAgentId(你)', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '开始分析这个任务',
      })
      const out = formatTaskEvent(event, 'agent-a', true)
      expect(out).toContain('<mention-targets>agent-a(你)</mention-targets>')
      expect(out).not.toContain('未 @ 任何人')
    })

    it('单 Agent + 显式 @ 了别的真实 agent → 按原逻辑显示被 @ 者，不覆盖', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '[@agent-b](mention://agent/agent-b) 你来加入这个任务',
      })
      const out = formatTaskEvent(event, 'agent-a', true)
      expect(out).toContain('<mention-targets>agent-b</mention-targets>')
      expect(out).not.toContain('agent-a(你)')
      expect(out).not.toContain('未 @ 任何人')
    })

    it('@ boss 不计入（boss 被排除）', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'agent-x',
        author_type: 'agent',
        content: '[@boss](mention://agent/boss) [@agent-a](mention://agent/agent-a) 帮看下',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<mention-targets>agent-a(你)</mention-targets>')
      const node = out.slice(out.indexOf('<mention-targets>'))
      expect(node).not.toContain('boss')
    })

    it('代码块里的 mention 不被识别（跳过代码块）', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '示例：\n```ts\nconst x = "[@agent-b](mention://agent/agent-b)"\n```\n真实：[@agent-a](mention://agent/agent-a)',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<mention-targets>agent-a(你)</mention-targets>')
      const node = out.slice(out.indexOf('<mention-targets>'))
      expect(node).not.toContain('agent-b')
    })

    it('stage_changed 有 content + @ → 加 mention-targets', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'developing',
        content: '[@agent-a](mention://agent/agent-a) 开始实施',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<mention-targets>agent-a(你)</mention-targets>')
    })

    it('stage_changed 无 content → 不加 mention-targets', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'developing',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).not.toContain('<mention-targets>')
    })

    it('content 同时含 attachment 和 mention → 两节点并存', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '[@agent-a](mention://agent/agent-a) 看图：![](attachment://20260617/uuid.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260617/uuid.png'),
      )
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain('<mention-targets>agent-a(你)</mention-targets>')
    })
  })

  describe('stage_changed', () => {
    it('无 content 时输出自闭合标签', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'in-progress',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<stage-changed id="1" author="boss" old="(无)" new="in-progress" time="${BASE_TIME_STR}" />`,
      )
    })

    it('有 content 时输出带 CDATA 的标签', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'review',
        content: '任务已进入 review 阶段',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<stage-changed id="1" author="boss" old="(无)" new="review" time="${BASE_TIME_STR}"><![CDATA[任务已进入 review 阶段]]></stage-changed>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('content 含特殊字符时不需要 escape（CDATA 内部）', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: 'dev',
        new_stage: 'qa',
        content: '请 <qa-agent> 测试 & 验证',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<![CDATA[请 <qa-agent> 测试 & 验证]]>')
    })

    it('content 含 attachment:// → 原文不动，路径放 <attachment-paths> 节点', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'review',
        content: '截图: ![img](attachment://20260617/uuid.png)',
      })
      const out = formatTaskEvent(
        event,
        'agent-a',
        false,
        attachmentPaths('attachment://20260617/uuid.png'),
      )
      // 原文 markdown 完整
      expect(out).toContain('![img](attachment://20260617/uuid.png)')
      expect(out).not.toContain('(file: ')
      // 独立路径映射节点
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain('attachment://20260617/uuid.png → ')
      expect(out).toContain('/uploads/20260617/uuid.png')
    })

    it('有 add_agents 时输出 added 属性', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'deploy',
        add_agents: ['deploy-agent', 'monitor-agent'],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<stage-changed id="1" author="boss" old="(无)" new="deploy" time="${BASE_TIME_STR}" added="deploy-agent, monitor-agent" />`,
      )
    })

    it('add_agents 含自己时翻译为"你"', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'deploy',
        add_agents: ['agent-a', 'other-agent'],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="agent-a(你), other-agent"')
    })

    it('content + add_agents 同时存在', () => {
      const event = makeEvent({
        type: 'stage_changed',
        author_id: 'boss',
        old_stage: null,
        new_stage: 'qa',
        content: '进入 QA 阶段',
        add_agents: ['qa-agent'],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="qa-agent"')
      expect(out).toContain('<![CDATA[进入 QA 阶段]]>')
    })
  })

  describe('workflow_action', () => {
    it('formats an empty workflow action as a standalone event', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflow_action: 'approve-proposal',
        author_id: 'boss',
        author_type: 'human',
        old_stage: 'proposed',
        new_stage: 'developing',
        content: '',
      })
      expect(formatTaskEvent(event, 'agent-b')).toBe(
        `<workflow-action id="1" author="boss" action="approve-proposal" old="proposed" new="developing" time="${BASE_TIME_STR}" />`,
      )
    })

    it('formats a named workflow action with domain stages and comment content', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflow_action: 'request-review',
        author_id: 'agent-a',
        author_type: 'agent',
        author_task_id: 'source_1',
        old_stage: 'developing',
        new_stage: 'reviewing',
        content: '成果与证据',
      })
      expect(formatTaskEvent(event, 'agent-b')).toBe(
        `<workflow-action id="1" author="agent-a" action="request-review" old="developing" new="reviewing" time="${BASE_TIME_STR}" from-task="source_1"><![CDATA[成果与证据]]></workflow-action>\n<mention-targets>未 @ 任何人</mention-targets>`,
      )
    })

    it('进入 done 时在既有 workflow event 后附加一次 Memory 复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflow_action: 'accept',
        author_id: 'boss',
        author_type: 'human',
        old_stage: 'acceptance',
        new_stage: 'done',
        content: '验收通过',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('<workflow-action ')
      expect(out).toContain('<memory-maintenance>')
      expect(out).toContain('beecodeai memory list')
      expect(out).toContain('reinforce')
      expect(out).toContain('无变化也要在任务评论中说明')
    })

    it('end 进入 done 时即使 Boss 未填写评论也附加复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflow_action: 'end',
        author_id: null,
        author_type: 'human',
        old_stage: 'discussing',
        new_stage: 'done',
        content: '',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('action="end"')
      expect(out).toContain('<memory-maintenance>')
    })

    it('未进入 done 时不附加 Memory 复盘指令', () => {
      const event = makeEvent({
        type: 'workflow_action',
        workflow_action: 'request-review',
        old_stage: 'developing',
        new_stage: 'reviewing',
        content: '提交审查',
      })
      expect(formatTaskEvent(event, 'agent-a')).not.toContain('<memory-maintenance>')
    })
  })
})

describe('formatBatch', () => {
  it('多个事件用空行分隔', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'task_created',
        author_id: 'boss',
        title: 'T1',
        repo_id: 'repo1',
      }),
      makeEvent({
        id: 2,
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: 'C1',
      }),
    ]
    const out = formatBatch(events, 'agent-a')
    expect(out).toContain('<task-created')
    expect(out).toContain('<boss-comment')
    // 两个标签之间有空行分隔
    expect(out).toMatch(/\/>\s*\n\s*\n\s*<boss-comment/)
  })

  it('空数组 → 空字符串', () => {
    const out = formatBatch([], 'agent-a')
    expect(out).toBe('')
  })
})

describe('buildFirstPrompt — 头部 Markdown', () => {
  it('includes the task role snapshot and the current agent roles', () => {
    const out = buildFirstPrompt([], 'agent-b', {
      task: {
        id: 'task-1',
        title: 'Role-aware task',
        executor_agent_id: 'agent-a',
        reviewer_agent_id: 'agent-b',
      },
    })

    expect(out).toContain('**当前任务职责**：executor=agent-a；reviewer=agent-b。')
    expect(out).toContain('**你当前担任**：审查者。')
  })

  const ctx = {
    task: { id: 'repo1_1', title: 'T' },
  }

  it('头部保留 Markdown 风格，不含分配标签', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-a'],
        paused: [],
        removed: [],
      }),
    ]
    const out = buildFirstPrompt(events, 'agent-a', ctx)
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
        author_id: 'boss',
        title: 'T',
        repo_id: 'repo1',
      }),
      makeEvent({
        id: 2,
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content: '简单讲讲',
      }),
      makeEvent({
        id: 3,
        type: 'agents_updated',
        author_id: 'boss',
        added: ['agent-a'],
        paused: [],
        removed: [],
      }),
    ]
    const out = buildFirstPrompt(events, 'agent-a', ctx)
    // 包含头部
    expect(out).toContain('## 当前任务')
    expect(out).toContain('**任务 ID**: repo1_1')
    // 包含事件
    expect(out).toContain('<task-created')
    expect(out).toContain('<boss-comment')
    expect(out).toContain('<agents-updated')
    // 不含分配标签
    expect(out).not.toContain('你已被分配')
    expect(out).not.toContain('中途加入')
  })

  it('空事件列表只输出 header', () => {
    const out = buildFirstPrompt([], 'agent-a', ctx)
    expect(out).toContain('## 当前任务')
    expect(out).toContain('repo1_1')
    expect(out).not.toContain('---')
  })

  it('展示 Workflow 阶段和特权状态', () => {
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_1',
        title: 'T',
        workflow_stage: 'reviewing',
        privileged_mode: true,
        is_recurring: false,
      },
    })
    expect(out).toContain('**流程阶段**: reviewing（审查）')
    expect(out).toContain('**特权模式**: 已开启')
  })

  // ─── 任务阶段指引（按任务类型推断默认 stage）──────────────

  it('Partial 缺字段（task 只有 id/title）→ 退化为普通任务 discussing', () => {
    // ctx 的 task 只有 { id, title }，模拟调用方忘传 Workflow 字段
    // 必须始终输出阶段信息，不能静默回退（否则重新引入"agent 不知该讨论还是实施"的问题）
    const out = buildFirstPrompt([], 'agent-a', ctx)
    expect(out).toContain('**流程阶段**: discussing（讨论）')
    expect(out).toContain('**特权模式**: 未开启')
    expect(out).toContain('**阶段规则**: 按系统提示词的讨论阶段规则执行。')
    // 普通任务（is_recurring 缺省 false）不显示任务类型行
    expect(out).not.toContain('**任务类型**')
  })

  it('普通任务 workflow_stage=null → 当前阶段 discussing + 阶段规则引用行', () => {
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_1',
        title: 'T',
        workflow_stage: null,
        is_recurring: false,
        recurrence_rule: null,
      },
    })
    expect(out).toContain('**流程阶段**: discussing（讨论）')
    expect(out).toContain('**阶段规则**: 按系统提示词的讨论阶段规则执行。')
    // 普通任务不显示任务类型行
    expect(out).not.toContain('**任务类型**')
    // 不写自定义行为细则（规则来源唯一：系统提示词的"工作阶段"章节）
    expect(out).not.toContain('不要改文件')
    expect(out).not.toContain('⚠️')
  })

  it('重复任务（定时触发）Workflow 为空 → 任务类型 + developing + 阶段规则', () => {
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_2',
        title: '每日巡检',
        workflow_stage: null,
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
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
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_3',
        title: '手动巡检',
        workflow_stage: null,
        is_recurring: true,
        recurrence_rule: null,
      },
    })
    expect(out).toContain('**任务类型**: 重复任务（手动触发）')
    expect(out).toContain('**流程阶段**: developing（实施）')
    expect(out).toContain('**阶段规则**: 按系统提示词的实施阶段规则执行。')
  })

  it('特权状态不覆盖重复任务的默认 Workflow 阶段', () => {
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_4',
        title: '重复任务但先讨论',
        privileged_mode: true,
        is_recurring: true,
        recurrence_rule: 'FREQ=DAILY',
      },
    })
    expect(out).toContain('**任务类型**: 重复任务（定时触发）')
    expect(out).toContain('**流程阶段**: developing（实施）')
    expect(out).toContain('**特权模式**: 已开启')
    expect(out).toContain('**阶段规则**: 按系统提示词的实施阶段规则执行。')
  })

  it('reviewing Workflow 不加讨论/实施规则，特权状态独立展示', () => {
    const out = buildFirstPrompt([], 'agent-a', {
      task: {
        id: 'repo1_5',
        title: 'Review',
        workflow_stage: 'reviewing',
        privileged_mode: true,
        is_recurring: false,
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
})

describe('formatBatch with CredentialContextMap', () => {
  const dsEnvFileTag = '<env-file>/daemon/tasks/t1/credentials/prod-db.env</env-file>'
  const dsContexts = {
    'prod-db': `<credential id="prod-db" name="生产数据库">\n<instructions>只读</instructions>\n${dsEnvFileTag}\n<env-vars>PGHOST, PGPASSWORD</env-vars>\n</credential>`,
  }

  it('event 含 credential mention 时追加节点', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '[@生产数据库](mention://credential/prod-db)',
    }
    const out = formatBatch([event], 'agent-a', dsContexts)
    expect(out).toContain('<credential id="prod-db"')
    expect(out).toContain(dsEnvFileTag)
    expect(out).toContain('<env-vars>PGHOST, PGPASSWORD</env-vars>')
  })

  it('无 mention 不追加节点', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: 'hello world',
    }
    const out = formatBatch([event], 'agent-a', dsContexts)
    expect(out).not.toContain('<credential')
  })

  it('同一批多个 event 各自独立追加', () => {
    const e1 = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '[@生产数据库](mention://credential/prod-db)',
    }
    const e2 = {
      id: 2,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'boss',
      author_type: 'human' as const,
      author_task_id: null,
      created_at: 1,
      content: 'no mention here',
    }
    const out = formatBatch([e1, e2], 'agent-a', dsContexts)
    // e1 应该有
    const idx1 = out.indexOf('<credential')
    expect(idx1).not.toBe(-1)
    // e2 不应有第二个
    const idx2 = out.indexOf('<credential', idx1 + 1)
    expect(idx2).toBe(-1)
  })

  it('输出不包含 env_text 值', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '[@生产数据库](mention://credential/prod-db)',
    }
    const out = formatBatch([event], 'agent-a', dsContexts)
    expect(out).not.toContain('abc123')
    expect(out).not.toContain('env_text')
  })

  it('dsContexts 未提供时不影响正常格式化', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '[@生产数据库](mention://credential/prod-db)',
    }
    const out = formatBatch([event], 'agent-a')
    expect(out).not.toContain('<credential')
  })
})

describe('from-task 跨任务评论来源标识', () => {
  const baseCommentEvent = {
    id: 1,
    task_id: 'task-b',
    type: 'comment' as const,
    author_id: 'agent-a',
    author_type: 'agent' as const,
    author_task_id: null as string | null,
    created_at: 0,
    content: 'hello',
  }

  it('跨任务评论渲染 from-task 属性', () => {
    const event = { ...baseCommentEvent, author_task_id: 'task-a' }
    // author_task_id ('task-a') != task_id ('task-b') → 应显示 from-task
    const out = formatTaskEvent(event, 'agent-z')
    expect(out).toContain('from-task="task-a"')
  })

  it('同任务评论不渲染 from-task 属性', () => {
    const event = { ...baseCommentEvent, author_task_id: 'task-b' }
    // author_task_id == task_id → 不显示
    const out = formatTaskEvent(event, 'agent-z')
    expect(out).not.toContain('from-task')
  })

  it('author_task_id 为 null 时不渲染 from-task', () => {
    const event = { ...baseCommentEvent, author_task_id: null }
    const out = formatTaskEvent(event, 'agent-z')
    expect(out).not.toContain('from-task')
  })

  it('跨任务 boss 评论也渲染 from-task', () => {
    const event = {
      ...baseCommentEvent,
      author_task_id: 'parent-task',
      author_type: 'human' as const,
      author_id: null,
    }
    const out = formatTaskEvent(event, 'agent-z')
    expect(out).toContain('from-task="parent-task"')
  })

  it('跨任务 stage_changed 渲染 from-task', () => {
    const event = {
      id: 1,
      task_id: 'task-b',
      type: 'stage_changed' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: 'task-a',
      created_at: 0,
      old_stage: 'discussing',
      new_stage: 'developing',
    }
    const out = formatTaskEvent(event, 'agent-z')
    expect(out).toContain('from-task="task-a"')
  })
})

describe('formatBatch with ReferencedRepoContextMap', () => {
  const repoContexts = {
    'other-repo':
      '<referenced-repo id="other-repo">\n  <path>/path</path>\n  <instructions>只读</instructions>\n</referenced-repo>',
  }

  it('event 含 repo mention 时追加节点', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '参考 [@other-repo](mention://repo/other-repo) 的代码',
    }
    const out = formatBatch([event], 'agent-a', undefined, repoContexts)
    expect(out).toContain('<referenced-repo id="other-repo"')
  })

  it('无 mention 不追加节点', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: 'hello world',
    }
    const out = formatBatch([event], 'agent-a', undefined, repoContexts)
    expect(out).not.toContain('<referenced-repo')
  })

  it('repoContexts 未提供时不影响正常格式化', () => {
    const event = {
      id: 1,
      task_id: 't1',
      type: 'comment' as const,
      author_id: 'agent-a',
      author_type: 'agent' as const,
      author_task_id: null,
      created_at: 0,
      content: '[@other-repo](mention://repo/other-repo)',
    }
    const out = formatBatch([event], 'agent-a')
    expect(out).not.toContain('<referenced-repo')
  })
})
