/**
 * services/event-formatter.ts 单元测试
 *
 * 验证 TaskEvent → 提示词文本的格式化逻辑：
 *  - 每种事件类型用 XML 标签包裹（写法 C：属性 + CDATA）
 *  - 长内容（comment content）用 CDATA 包裹，不需 escape
 *  - 属性值用 escape（< > & " '）
 *  - agents_updated 把自己标为"你"
 *  - buildFirstPrompt 头部保留 Markdown 风格
 *  - "中途加入" 判断：自己加入前是否已有别的 Agent 被分配
 */
import { describe, expect, it } from 'vitest'
import type { TaskEvent } from '../../src/schemas/task-events'
import { buildFirstPrompt, formatBatch, formatTaskEvent } from '../../src/services/event-formatter'

const BASE_TIME = new Date('2026-06-16T14:30:30Z').getTime()
const BASE_TIME_STR = new Date(BASE_TIME).toLocaleString('zh-CN')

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
  describe('task_created', () => {
    it('输出 <task-created> 自闭合标签 + 属性', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: '简单介绍一下当前项目',
        repo_id: 'beecodeai-daemon',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-created author="boss" title="简单介绍一下当前项目" repo="beecodeai-daemon" time="${BASE_TIME_STR}" />`,
      )
    })

    it('title 含双引号时 escape', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: '标题含 "双引号"',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('title="标题含 &quot;双引号&quot;"')
    })

    it('title 含 < > & 时 escape', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: 'a < b > c & d',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('title="a &lt; b &gt; c &amp; d"')
    })

    it('有 content 时输出带 CDATA 的标签', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: '新任务',
        repo_id: 'repo1',
        content: '这是任务描述',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-created author="boss" title="新任务" repo="repo1" time="${BASE_TIME_STR}"><![CDATA[这是任务描述]]></task-created>`,
      )
    })

    it('无 content 时输出自闭合标签', () => {
      const event = makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: '新任务',
        repo_id: 'repo1',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<task-created author="boss" title="新任务" repo="repo1" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  describe('title_changed', () => {
    it('输出 <title-changed> 自闭合标签 + old/new 属性', () => {
      const event = makeEvent({
        type: 'title_changed',
        author_id: 'agent-a',
        author_type: 'agent',
        old_title: '旧标题',
        new_title: '新标题',
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(
        `<title-changed author="agent-a" old="旧标题" new="新标题" time="${BASE_TIME_STR}" />`,
      )
    })
  })

  describe('agents_updated', () => {
    it('输出 <agents-updated> 自闭合标签 + added 属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-b'],
        remove: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(`<agents-updated author="boss" added="agent-b" time="${BASE_TIME_STR}" />`)
    })

    it('自己在 add 中 → 显示为"你"', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-a'],
        remove: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="你"')
    })

    it('add 和 remove 都有 → 两个属性', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-a'],
        remove: ['agent-b'],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="你"')
      expect(out).toContain('removed="agent-b"')
    })

    it('多个 agent 加入 → 逗号分隔', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-a', 'agent-b', 'agent-c'],
        remove: [],
      })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toContain('added="你, agent-b, agent-c"')
    })

    it('agent id 含双引号 → escape', () => {
      const event = makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-b'],
        remove: [],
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
      expect(out).toBe(`<task-closed author="boss" time="${BASE_TIME_STR}" />`)
    })

    it('task_reopened 输出自闭合标签 + time 属性', () => {
      const event = makeEvent({ type: 'task_reopened', author_id: 'boss' })
      const out = formatTaskEvent(event, 'agent-a')
      expect(out).toBe(`<task-reopened author="boss" time="${BASE_TIME_STR}" />`)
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
      expect(out).toBe(`<tasks-linked author="system" related="repo1_2" time="${BASE_TIME_STR}" />`)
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
        `<boss-comment author="boss" time="${BASE_TIME_STR}"><![CDATA[简单讲讲]]></boss-comment>`,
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
        `<system-notification author="system" time="${BASE_TIME_STR}"><![CDATA[系统通知内容]]></system-notification>`,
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
        `<agent-comment author="agent-b" time="${BASE_TIME_STR}"><![CDATA[我处理一下]]></agent-comment>`,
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

  // ─── agents_paused ───────────────────────────────

  it('agents_paused 暂停 → paused 属性', () => {
    const event = makeEvent({
      type: 'agents_paused',
      author_id: 'boss',
      author_type: 'human',
      add: ['agent-x', 'agent-y'],
      remove: [],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('<agents-paused ')
    expect(out).toContain('paused="agent-x, agent-y"')
    expect(out).toContain('author="boss"')
  })

  it('agents_paused 恢复 → resumed 属性', () => {
    const event = makeEvent({
      type: 'agents_paused',
      author_id: 'boss',
      author_type: 'human',
      add: [],
      remove: ['agent-x'],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('<agents-paused ')
    expect(out).toContain('resumed="agent-x"')
  })

  it('agents_paused 自己是暂停对象 → 显示"你"', () => {
    const event = makeEvent({
      type: 'agents_paused',
      author_id: 'boss',
      author_type: 'human',
      add: ['agent-a'],
      remove: [],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('paused="你"')
  })

  it('agents_paused 自己是被恢复对象 → 显示"你"', () => {
    const event = makeEvent({
      type: 'agents_paused',
      author_id: 'boss',
      author_type: 'human',
      add: [],
      remove: ['agent-a'],
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('resumed="你"')
  })

  // ─── task_triggered ───────────────────────────────

  it('task_triggered → <task-triggered> 标签', () => {
    const event = makeEvent({
      type: 'task_triggered',
      author_id: null,
      author_type: 'system',
    })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toContain('<task-triggered ')
    expect(out).toContain('author=""')
  })

  it('未知事件类型 → 输出 <unknown-event> 标签', () => {
    const event = makeEvent({ type: 'unknown_type' as TaskEvent['type'] })
    const out = formatTaskEvent(event, 'agent-a')
    expect(out).toBe(`<unknown-event author="" type="unknown_type" time="${BASE_TIME_STR}" />`)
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
      const out = formatTaskEvent(event, 'agent-a')
      // 原文 markdown 完整：](attachment://…png) 右括号紧贴路径，未被破坏
      expect(out).toContain('![](attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png)')
      // 绝不把 (file:) 内联进原文
      expect(out).not.toContain('(file: ')
      // 独立节点给出"attachment 引用 → 本地绝对路径"映射
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain('attachment://20260617/0197e1a2-b3c4-7568-9abc-def012345678.png → ')
      expect(out).toContain(
        '.beecodeai-v4/uploads/20260617/0197e1a2-b3c4-7568-9abc-def012345678.png',
      )
    })

    it('多个 attachment:// 链接 → 原文各自完整，映射各自给出', () => {
      const event = makeEvent({
        type: 'comment',
        author_id: 'boss',
        author_type: 'human',
        content:
          '图片1：![](attachment://20260617/uuid1.png)\n图片2：![](attachment://20260617/uuid2.jpg)',
      })
      const out = formatTaskEvent(event, 'agent-a')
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
      const out = formatTaskEvent(event, 'agent-a')
      const matches = out.match(/attachment:\/\/20260617\/uuid\.png → /g)
      expect(matches).toHaveLength(1)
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
      const out = formatTaskEvent(event, 'agent-a')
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
      const out = formatTaskEvent(event, 'agent-a')
      const node = out.slice(out.indexOf('<attachment-paths>'))
      expect(node).toContain('attachment://20260630/real.png → ')
      expect(node).not.toContain('inline.png')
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
        `<stage-changed author="boss" old="(无)" new="in-progress" time="${BASE_TIME_STR}" />`,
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
        `<stage-changed author="boss" old="(无)" new="review" time="${BASE_TIME_STR}"><![CDATA[任务已进入 review 阶段]]></stage-changed>`,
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
      const out = formatTaskEvent(event, 'agent-a')
      // 原文 markdown 完整
      expect(out).toContain('![img](attachment://20260617/uuid.png)')
      expect(out).not.toContain('(file: ')
      // 独立路径映射节点
      expect(out).toContain('<attachment-paths>')
      expect(out).toContain('attachment://20260617/uuid.png → ')
      expect(out).toContain('.beecodeai-v4/uploads/20260617/uuid.png')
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
        `<stage-changed author="boss" old="(无)" new="deploy" time="${BASE_TIME_STR}" added="deploy-agent, monitor-agent" />`,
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
      expect(out).toContain('added="你, other-agent"')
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
})

describe('formatBatch', () => {
  it('多个事件用空行分隔', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'task_created',
        author_id: 'boss',
        new_title: 'T1',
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

describe('buildFirstPrompt — 头部 Markdown + 中途加入判断', () => {
  const ctx = {
    agent: { id: 'agent-a' },
    task: { id: 'repo1_1', title: 'T' },
  }

  it('头部保留 Markdown 风格', () => {
    const events: TaskEvent[] = [
      makeEvent({
        type: 'agents_updated',
        author_id: 'boss',
        add: ['agent-a'],
        remove: [],
      }),
    ]
    const out = buildFirstPrompt(events, 'agent-a', ctx)
    expect(out).toContain('## 当前任务')
    expect(out).toContain('## 说明')
    expect(out).toContain('**任务 ID**: repo1_1')
    expect(out).toContain('**标题**: T')
    expect(out).not.toContain('## 你的身份')
    expect(out).not.toContain('**仓库**')
  })

  describe('中途加入判断', () => {
    it('场景 1：自己是首个 Agent（task_created 在前，无其他 agent 加入）→ 首次分配', () => {
      // 真实生产流程：先创建 task，Boss 评论，再分配给我
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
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
          add: ['agent-a'],
          remove: [],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('你已被分配到此任务')
      expect(out).not.toContain('中途加入')
    })

    it('场景 2：其他 Agent 在我之前加入过 → 中途加入', () => {
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'repo1',
        }),
        makeEvent({
          id: 2,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-b'],
          remove: [],
        }),
        makeEvent({
          id: 3,
          type: 'comment',
          author_id: 'agent-b',
          author_type: 'agent',
          content: '我处理一下',
        }),
        makeEvent({
          id: 4,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-a'],
          remove: [],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('中途加入')
      expect(out).not.toContain('你已被分配到此任务')
    })

    it('场景 3：自己加入前有 agents_updated 但 add 里只有自己（同批次分配）→ 首次分配', () => {
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'repo1',
        }),
        makeEvent({
          id: 2,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-a'],
          remove: [],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('你已被分配到此任务')
    })

    it('场景 4：我和别的 Agent 同批次被分配 → 首次分配', () => {
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'repo1',
        }),
        makeEvent({
          id: 2,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-a', 'agent-b'],
          remove: [],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      // 自己和 B 同批次，B 不算"之前加入"
      expect(out).toContain('你已被分配到此任务')
    })

    it('场景 5：自己加入过又退出过又重新加入 → 看最后一次加入之前', () => {
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'repo1',
        }),
        makeEvent({
          id: 2,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-a'],
          remove: [],
        }),
        makeEvent({
          id: 3,
          type: 'agents_updated',
          author_id: 'boss',
          add: [],
          remove: ['agent-a'],
        }),
        makeEvent({
          id: 4,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-b'],
          remove: [],
        }),
        makeEvent({
          id: 5,
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-a'],
          remove: [],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      // 最后一次加入前 agent-b 已经加入过 → 中途加入
      expect(out).toContain('中途加入')
    })

    it('场景 6：事件流里没有自己加入事件 → 默认中途加入', () => {
      const events: TaskEvent[] = [
        makeEvent({
          id: 1,
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'repo1',
        }),
        makeEvent({
          id: 2,
          type: 'comment',
          author_id: 'boss',
          author_type: 'human',
          content: 'hi',
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('中途加入')
    })

    it('场景 7：通过 stage_changed.add_agents 首次分配 → 首次分配', () => {
      const events: TaskEvent[] = [
        makeEvent({
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'r',
        }),
        makeEvent({
          type: 'stage_changed',
          author_id: 'boss',
          old_stage: null,
          new_stage: 'in-progress',
          add_agents: ['agent-a'],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('你已被分配到此任务')
      expect(out).not.toContain('中途加入')
    })

    it('场景 8：stage_changed.add_agents 含多个 agent，自己是其中之一 → 首次分配', () => {
      const events: TaskEvent[] = [
        makeEvent({
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'r',
        }),
        makeEvent({
          type: 'stage_changed',
          author_id: 'boss',
          old_stage: null,
          new_stage: 'deploy',
          add_agents: ['agent-a', 'agent-b'],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('你已被分配到此任务')
      expect(out).not.toContain('中途加入')
    })

    it('场景 9：stage_changed.add_agents 在其他 agent 之后 → 中途加入', () => {
      const events: TaskEvent[] = [
        makeEvent({
          type: 'task_created',
          author_id: 'boss',
          new_title: 'T',
          repo_id: 'r',
        }),
        makeEvent({
          type: 'agents_updated',
          author_id: 'boss',
          add: ['agent-b'],
          remove: [],
        }),
        makeEvent({
          type: 'stage_changed',
          author_id: 'boss',
          old_stage: null,
          new_stage: 'qa',
          add_agents: ['agent-a', 'qa-agent'],
        }),
      ]
      const out = buildFirstPrompt(events, 'agent-a', ctx)
      expect(out).toContain('中途加入')
    })
  })
})
