import { describe, expect, it } from 'vitest'
import type { SDKMessage } from '@/lib/schemas/messages.js'
import { buildStateFromEvents } from '@/services/chat-state-machine/index.js'
import type { SystemBlock } from '@/types/chat.js'

describe('chat-state-machine: context_compaction marker', () => {
  it('renders a readable 上下文已压缩 system block', () => {
    const data = buildStateFromEvents([
      { type: 'system', subtype: 'context_compaction' },
    ] as unknown as SDKMessage[])

    expect(data.blocks).toHaveLength(1)
    const block = data.blocks[0] as SystemBlock
    expect(block.type).toBe('system')
    expect(block.variant).toBe('info')
    expect(block.headline).toBe('上下文已压缩')
    expect(block.detail).toContain('摘要')
  })

  it('counts each successful compaction and ignores other system subtypes', () => {
    const data = buildStateFromEvents([
      { type: 'system', subtype: 'context_compaction' },
      { type: 'system', subtype: 'context_compaction' },
      { type: 'system', subtype: 'status', message: 'running' },
    ] as unknown as SDKMessage[])

    expect(data.compactionCount).toBe(2)
  })

  it('keeps unknown system subtypes on the generic fallback', () => {
    const data = buildStateFromEvents([
      { type: 'system', subtype: 'something_unknown' },
    ] as unknown as SDKMessage[])

    const block = data.blocks[0] as SystemBlock
    expect(block.headline).toBe('system/something_unknown')
  })
})
