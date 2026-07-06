/**
 * RuntimeManager 单元测试
 */

import { describe, expect, it } from 'vitest'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../../src/runtime/interface'
import {
  DEFAULT_RUNTIME_TYPE,
  getRuntimeManager,
  RUNTIME_TYPES,
  RuntimeManager,
  resetRuntimeManager,
} from '../../src/runtime/manager'

// ─── 测试用 mock runtime ─────────────────────────────────────────────────

function makeMockRuntime(id: string, name: string): IRuntime {
  return {
    id,
    name,
    createSession: async (_opts: RuntimeSessionOptions): Promise<IRuntimeSession> => {
      return {
        sessionId: `mock-${id}-session`,
        messages: async function* () {
          yield { type: 'system', subtype: 'init' } as never
        },
        interrupt: async () => {},
        close: async () => {},
      }
    },
  }
}

// ─── 测试 ────────────────────────────────────────────────────────────────

describe('RuntimeManager', () => {
  it('应该初始化为空', () => {
    const mgr = new RuntimeManager()
    expect(mgr.listRegistered()).toEqual([])
  })

  it('应该注册并获取 runtime', () => {
    const mgr = new RuntimeManager()
    const runtime = makeMockRuntime('test', 'Test Runtime')
    mgr.register(runtime)

    expect(mgr.listRegistered()).toEqual(['test'])
    expect(mgr.getRuntime('test')).toBe(runtime)
  })

  it('重复注册应该抛错', () => {
    const mgr = new RuntimeManager()
    mgr.register(makeMockRuntime('dup', 'First'))
    expect(() => mgr.register(makeMockRuntime('dup', 'Second'))).toThrow('already registered')
  })

  it('getRuntime 返回 undefined 对于未注册的类型', () => {
    const mgr = new RuntimeManager()
    expect(mgr.getRuntime('nonexistent')).toBeUndefined()
  })

  it('requireSupported 应该对合法类型不抛错', () => {
    const mgr = new RuntimeManager()
    // 'claude' 和 'codex' 都在 RUNTIME_TYPES 中
    expect(() => mgr.requireSupported('claude')).not.toThrow()
    expect(() => mgr.requireSupported('codex')).not.toThrow()
  })

  it('requireSupported 应该对非法类型抛错', () => {
    const mgr = new RuntimeManager()
    expect(() => mgr.requireSupported('invalid-runtime')).toThrow('Unsupported runtime type')
    expect(() => mgr.requireSupported('opencode')).not.toThrow()
  })

  it('listSupported 应该返回所有已实现的类型', () => {
    const mgr = new RuntimeManager()
    const supported = mgr.listSupported()
    expect(supported).toEqual([
      'claude',
      'codex',
      'opencode',
      'codebuddy',
      'goose',
      'mimocode',
      'qwencode',
      'kimicode',
    ])
  })

  it('listRegistered 只返回已注册的 runtime', () => {
    const mgr = new RuntimeManager()
    // listSupported 包含 codex，但 listRegistered 不包含（Codex 按需创建）
    mgr.register(makeMockRuntime('claude', 'Claude Code'))
    expect(mgr.listRegistered()).toEqual(['claude'])
  })
})

describe('RUNTIME_TYPES 常量', () => {
  it('应该包含 claude 和 codex', () => {
    expect(RUNTIME_TYPES).toContain('claude')
    expect(RUNTIME_TYPES).toContain('codex')
  })

  it('默认值应该是 claude', () => {
    expect(DEFAULT_RUNTIME_TYPE).toBe('claude')
  })
})

describe('getRuntimeManager / resetRuntimeManager', () => {
  it('getRuntimeManager 应该返回单例', () => {
    resetRuntimeManager()
    const a = getRuntimeManager()
    const b = getRuntimeManager()
    expect(a).toBe(b)
  })

  it('resetRuntimeManager 应该清除单例', () => {
    const a = getRuntimeManager()
    resetRuntimeManager()
    const b = getRuntimeManager()
    expect(a).not.toBe(b)
  })
})
