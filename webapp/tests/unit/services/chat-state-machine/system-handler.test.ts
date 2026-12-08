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
describe('chat-state-machine: bash background finished marker', () => {
  const build = (data: Record<string, unknown>) =>
    buildStateFromEvents([
      { type: 'system', subtype: 'bash_background_finished', ...data },
    ] as unknown as SDKMessage[])

  it('renders a readable finished message with command and output path', () => {
    const data = build({
      kind: 'bash_background_finished',
      status: 'finished',
      exitCode: 0,
      command: 'sleep 130; echo background-done',
      outputPath: '/tmp/bash-jobs/x/output.log',
    })

    expect(data.blocks).toHaveLength(1)
    const block = data.blocks[0] as SystemBlock
    expect(block.type).toBe('system')
    expect(block.variant).toBe('info')
    expect(block.headline).toBe('后台任务结束 · 退出码 0')
    expect(block.detail).toContain('命令：sleep 130; echo background-done')
    expect(block.detail).toContain('输出：/tmp/bash-jobs/x/output.log')
    expect(block.detail).not.toContain('...')
  })

  it('renders a killed message with the real exit code', () => {
    const data = build({ status: 'killed', exitCode: 143, command: 'x', outputPath: '/tmp/x' })
    const block = data.blocks[0] as SystemBlock
    expect(block.headline).toBe('后台任务已终止 · 退出码 143')
  })

  it('renders a timed out message without inventing an exit code', () => {
    const data = build({ status: 'timed_out', command: 'x', outputPath: '/tmp/x' })
    const block = data.blocks[0] as SystemBlock
    expect(block.headline).toBe('后台任务已终止 · 超过时限')
  })
})
