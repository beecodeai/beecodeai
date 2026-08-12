import { describe, expect, it } from 'vitest'
import {
  buildAgentMemoryState,
  renderEffectiveAgentMemory,
} from '../../src/services/agent-memory.js'

interface TestMemory {
  id: number
  agent_id: string
  content: string
  maintained_by: 'human' | 'agent'
  created_task_id: string | null
  last_used_task_id: string | null
  last_activated_at: number
  created_at: number
  updated_at: number
  deleted_at: number | null
}

interface MemoryView extends TestMemory {
  status: 'active' | 'overflow' | 'forgotten'
  rank: number | null
  content_chars: number
}

interface MemoryState {
  effective_context: { capacity_chars: number; used_chars: number }
  memories: MemoryView[]
}

const build = buildAgentMemoryState as unknown as (
  memories: TestMemory[],
  options?: { capacityChars?: number; includeForgotten?: boolean },
) => MemoryState
const render = renderEffectiveAgentMemory as unknown as (memories: MemoryView[]) => string

function memory(overrides: Partial<TestMemory> & Pick<TestMemory, 'id' | 'content'>): TestMemory {
  return {
    id: overrides.id,
    agent_id: 'agent-a',
    content: overrides.content,
    maintained_by: overrides.maintained_by ?? 'agent',
    created_task_id: overrides.created_task_id ?? null,
    last_used_task_id: overrides.last_used_task_id ?? null,
    last_activated_at: overrides.last_activated_at ?? overrides.id,
    created_at: overrides.created_at ?? 1,
    updated_at: overrides.updated_at ?? 1,
    deleted_at: overrides.deleted_at ?? null,
  }
}

describe('buildAgentMemoryState', () => {
  it('按活跃度贪心装填，放不下整条时继续尝试后面的较短记忆', () => {
    const state = build(
      [
        memory({ id: 1, content: 'xy', last_activated_at: 100 }),
        memory({ id: 2, content: '😀ab', last_activated_at: 200 }),
        memory({ id: 3, content: '123456', last_activated_at: 300 }),
      ],
      { capacityChars: 5 },
    )

    expect(state.effective_context).toEqual({ capacity_chars: 5, used_chars: 5 })
    expect(
      state.memories.map(({ id, rank, status, content_chars }) => ({
        id,
        rank,
        status,
        content_chars,
      })),
    ).toEqual([
      { id: 3, rank: 1, status: 'overflow', content_chars: 6 },
      { id: 2, rank: 2, status: 'active', content_chars: 3 },
      { id: 1, rank: 3, status: 'active', content_chars: 2 },
    ])
  })

  it('同一活跃时间按较新 ID 排前，并按需把 forgotten 追加在当前记忆之后', () => {
    const rows = [
      memory({ id: 1, content: 'old', last_activated_at: 100 }),
      memory({ id: 2, content: 'new', last_activated_at: 100 }),
      memory({ id: 3, content: 'gone', deleted_at: 300, last_activated_at: 50 }),
    ]

    expect(build(rows).memories.map((item) => item.id)).toEqual([2, 1])
    expect(
      build(rows, { includeForgotten: true }).memories.map(({ id, status, rank }) => ({
        id,
        status,
        rank,
      })),
    ).toEqual([
      { id: 2, status: 'active', rank: 1 },
      { id: 1, status: 'active', rank: 2 },
      { id: 3, status: 'forgotten', rank: null },
    ])
  })
})

describe('renderEffectiveAgentMemory', () => {
  it('只按 ID 升序渲染 active 记忆，并确定性转义 XML 正文', () => {
    const state = build(
      [
        memory({ id: 7, content: 'B < C', last_activated_at: 100 }),
        memory({
          id: 3,
          content: 'A & "quoted"',
          maintained_by: 'human',
          last_activated_at: 200,
        }),
        memory({ id: 9, content: 'this memory is too large', last_activated_at: 300 }),
      ],
      { capacityChars: 18 },
    )

    expect(render(state.memories)).toBe(`<agent_memory>
  <memory id="3" maintained_by="human">
    A &amp; &quot;quoted&quot;
  </memory>
  <memory id="7" maintained_by="agent">
    B &lt; C
  </memory>
</agent_memory>`)
  })

  it('active 集合不变时，活跃度排序变化不改变注入文本', () => {
    const rows = [memory({ id: 2, content: 'two' }), memory({ id: 1, content: 'one' })]
    const before = build(rows)
    const after = build([
      { ...rows[0], last_activated_at: 1 },
      { ...rows[1], last_activated_at: 2 },
    ])

    expect(render(after.memories)).toBe(render(before.memories))
  })

  it('没有 active 记忆时不输出注入块', () => {
    expect(
      render(
        build([memory({ id: 1, content: 'forgotten', deleted_at: 2 })], {
          includeForgotten: true,
        }).memories,
      ),
    ).toBe('')
  })
})
