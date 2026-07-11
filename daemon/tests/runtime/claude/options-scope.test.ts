/**
 * buildAgentSdkOptions resourceScope 接入测试
 *
 * 验证：
 * - 传 resourceScope 时生成 spawnClaudeCodeProcess 回调
 * - 不传时不设置该回调（走 SDK 原生 spawn 路径）
 */

import { describe, expect, it, vi } from 'vitest'

// buildAgentSdkOptions 用 getSessionInfo 无关；但 findClaudeCodePath 会查系统，
// 保持真实即可（找不到返回 null，不影响本测试断言）。
vi.mock('@anthropic-ai/claude-agent-sdk', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual }
})

import type { RuntimeResourceScope } from '../../../src/resources/interface'
import { buildAgentSdkOptions } from '../../../src/runtime/claude/options'

function fakeScope(): RuntimeResourceScope {
  return {
    sessionId: 'sess-x',
    async attachPid() {},
    async kill() {},
    async stats() {
      return {
        cpuUsageUsec: 0,
        cpuThrottledUsec: 0,
        cpuNrThrottled: 0,
        memoryCurrent: 0,
        memoryPeak: 0,
        pidsCurrent: 0,
        ioStats: [],
      }
    },
    async close() {},
    async isAlive() {
      return true
    },
  }
}

describe('buildAgentSdkOptions resourceScope 接入', () => {
  it('传 resourceScope 时设置 spawnClaudeCodeProcess 回调', async () => {
    const opts = await buildAgentSdkOptions(
      '/work',
      false,
      undefined,
      undefined,
      'sess-x',
      undefined,
      undefined,
      undefined,
      fakeScope(),
    )
    expect(typeof (opts as Record<string, unknown>).spawnClaudeCodeProcess).toBe('function')
  })

  it('不传 resourceScope 时不设置 spawnClaudeCodeProcess', async () => {
    const opts = await buildAgentSdkOptions('/work', false)
    expect((opts as Record<string, unknown>).spawnClaudeCodeProcess).toBeUndefined()
  })
})
