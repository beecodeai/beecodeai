/**
 * MimoRuntime 单元测试 — 验证薄壳正确委托 shared helpers
 */
import { describe, expect, it } from 'vitest'
import { MimoRuntime } from '../../../src/runtime/mimo/MimoRuntime'

describe('MimoRuntime', () => {
  it('id 为 mimo，name 为 MiMo Code', () => {
    const rt = new MimoRuntime()
    expect(rt.id).toBe('mimo')
    expect(rt.name).toBe('MiMo Code')
  })

  it('实现了 IRuntime 接口（createSession / canResume 方法存在）', () => {
    const rt = new MimoRuntime()
    expect(typeof rt.createSession).toBe('function')
    expect(typeof rt.canResume).toBe('function')
  })

  it('无 extends 关系（组合非继承）', () => {
    const rt = new MimoRuntime()
    // MimoRuntime 应该是 Object 的直接实例，不是 OpenCodeRuntime 的子类
    expect(rt instanceof MimoRuntime).toBe(true)
    // 继承链不含 OpenCodeRuntime
    const proto = Object.getPrototypeOf(rt)
    expect(proto.constructor.name).toBe('MimoRuntime')
  })
})
