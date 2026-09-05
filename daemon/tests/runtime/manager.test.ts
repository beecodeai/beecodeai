/**
 * RuntimeManager 单元测试
 */

import { describe, expect, it } from 'vitest'
import type { IRuntime, IRuntimeSession, RuntimeSessionOptions } from '../../src/runtime/interface'
import {
  DEFAULT_RUNTIME_TYPE,
  getRuntimeManager,
  isOpencodeFamily,
  OPENCODE_FAMILY_RUNTIME_TYPES,
  RUNTIME_TYPES,
  RuntimeManager,
  resetRuntimeManager,
  runtimeToServeCommand,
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
      'deepseekharness',
      'pi',
    ])
  })

  it('listRegistered 只返回已注册的 runtime', () => {
    const mgr = new RuntimeManager()
    // listSupported 包含 codex，但 listRegistered 不包含（Codex 按需创建）
    mgr.register(makeMockRuntime('claude', 'Claude Code'))
    expect(mgr.listRegistered()).toEqual(['claude'])
  })

  it('reports a managed Worker runtime as available without exposing an in-process runtime', async () => {
    const mgr = new RuntimeManager()
    mgr.registerManaged('kimicode', async () => '1.2.3')

    expect(mgr.listRegistered()).toEqual(['kimicode'])
    expect(mgr.getRuntime('kimicode')).toBeUndefined()
    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'kimicode',
          registered: true,
          included: true,
          deliveryLevel: 'required',
          execution: 'externalProduct',
          availability: 'available',
          version: '1.2.3',
        }),
      ]),
    )
  })
  it('reports CodeBuddy unavailable when its user executable is missing', async () => {
    const mgr = new RuntimeManager()
    mgr.registerManaged('codebuddy')

    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'codebuddy',
          registered: true,
          included: true,
          deliveryLevel: 'required',
          execution: 'externalProduct',
          availability: 'unavailable',
          unavailableReason: 'codebuddy is not installed or could not be started',
        }),
      ]),
    )
  })

  it('reports Qwen unavailable when its user executable is missing', async () => {
    const mgr = new RuntimeManager()
    mgr.registerManaged('qwencode')

    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'qwencode',
          registered: true,
          included: true,
          deliveryLevel: 'required',
          execution: 'externalProduct',
          availability: 'unavailable',
          unavailableReason: 'qwen is not installed or could not be started',
        }),
      ]),
    )
  })

  it('reports a missing external product as unavailable without unregistering its adapter', async () => {
    const mgr = new RuntimeManager()
    mgr.registerManaged('claude', async () => undefined)

    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'claude',
          registered: true,
          included: true,
          deliveryLevel: 'required',
          execution: 'externalProduct',
          availability: 'unavailable',
          unavailableReason: 'claude is not installed or could not be started',
        }),
      ]),
    )
  })

  it('exposes a managed Runtime compatibility error as its unavailable reason', async () => {
    const mgr = new RuntimeManager()
    mgr.registerManaged('deepseekharness', async () => {
      throw new Error('DeepSeek Harness requires Node.js ^22.19 or >=24')
    })

    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'deepseekharness',
          availability: 'unavailable',
          unavailableReason: 'DeepSeek Harness requires Node.js ^22.19 or >=24',
        }),
      ]),
    )
  })

  it('distinguishes registration failure from an adapter excluded at build time', async () => {
    const mgr = new RuntimeManager()

    await expect(mgr.listRuntimeInfos()).resolves.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: 'claude',
          included: true,
          registered: false,
          availability: 'unavailable',
          unavailableReason: 'Runtime adapter failed to register',
        }),
      ]),
    )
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

describe('isOpencodeFamily', () => {
  it('opencode → true', () => {
    expect(isOpencodeFamily('opencode')).toBe(true)
  })

  it('mimocode → true', () => {
    expect(isOpencodeFamily('mimocode')).toBe(true)
  })

  it('claude → false', () => {
    expect(isOpencodeFamily('claude')).toBe(false)
  })

  it('codex → false', () => {
    expect(isOpencodeFamily('codex')).toBe(false)
  })

  it('codebuddy → false', () => {
    expect(isOpencodeFamily('codebuddy')).toBe(false)
  })

  it('未知 runtime → false', () => {
    expect(isOpencodeFamily('unknown')).toBe(false)
  })
})

describe('runtimeToServeCommand', () => {
  it('mimocode → mimo', () => {
    expect(runtimeToServeCommand('mimocode')).toBe('mimo')
  })

  it('opencode → opencode (1:1)', () => {
    expect(runtimeToServeCommand('opencode')).toBe('opencode')
  })

  it('claude → claude (1:1)', () => {
    expect(runtimeToServeCommand('claude')).toBe('claude')
  })

  it('codex → codex (1:1)', () => {
    expect(runtimeToServeCommand('codex')).toBe('codex')
  })
})

describe('OPENCODE_FAMILY_RUNTIME_TYPES', () => {
  it('应该包含 opencode 和 mimocode', () => {
    expect(OPENCODE_FAMILY_RUNTIME_TYPES).toEqual(['opencode', 'mimocode'])
  })

  it('与 isOpencodeFamily 一致', () => {
    for (const rt of OPENCODE_FAMILY_RUNTIME_TYPES) {
      expect(isOpencodeFamily(rt)).toBe(true)
    }
  })
})
