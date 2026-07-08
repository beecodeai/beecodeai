/**
 * OpenCodeRuntime 单元测试 — canResume
 *
 * per-session server 模式下，daemon 重启后 server 一定不存在，
 * canResume 始终返回 false，不查询 DB 或 server。
 */

import { describe, expect, it } from 'vitest'
import { OpenCodeRuntime } from '../../../src/runtime/opencode/OpenCodeRuntime'

describe('OpenCodeRuntime.canResume', () => {
  it('始终返回 false（per-session server 无共享 server 可验证）', async () => {
    const runtime = new OpenCodeRuntime()
    const result = await runtime.canResume('daemon-s1', '/tmp/work')
    expect(result).toBe(false)
  })
})
