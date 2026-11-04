import { describe, expect, it } from 'vitest'
import {
  assertEngineInstallSupported,
  canInstallEngineSeparately,
} from '../../src/runtime/engine-install-support'

describe('assertEngineInstallSupported — Android 上引擎随 APK 更新', () => {
  it('android 拒绝安装任何引擎，并说明原因', () => {
    expect(() => assertEngineInstallSupported('claude', 'android')).toThrowError(/随 APK 更新/)
    expect(() => assertEngineInstallSupported('pi', 'android')).toThrowError(/随 APK 更新/)
  })

  it('其它平台不受影响', () => {
    expect(() => assertEngineInstallSupported('claude', 'linux')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'win32')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'darwin')).not.toThrow()
  })
})

describe('canInstallEngineSeparately — 与"能不能跑"分开的判据', () => {
  it('android 上一律不能单独安装（装到 ~/.local 不会被用到）', () => {
    expect(canInstallEngineSeparately('android')).toBe(false)
  })

  it('其它平台可以单独安装', () => {
    expect(canInstallEngineSeparately('linux')).toBe(true)
    expect(canInstallEngineSeparately('darwin')).toBe(true)
    expect(canInstallEngineSeparately('win32')).toBe(true)
  })
})
