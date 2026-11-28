import { describe, expect, it } from 'vitest'
import {
  assertEngineInstallSupported,
  canInstallEngineSeparately,
} from '../../src/runtime/engine-install-support'

describe('assertEngineInstallSupported — Android 上按引擎判定', () => {
  it('android 放行 Claude Code / Codex / CodeBuddy，拒绝预装的 Pi', () => {
    expect(() => assertEngineInstallSupported('claude', 'android')).not.toThrow()
    expect(() => assertEngineInstallSupported('codex', 'android')).not.toThrow()
    expect(() => assertEngineInstallSupported('codebuddy', 'android')).not.toThrow()
    expect(() => assertEngineInstallSupported('pi', 'android')).toThrowError(/随 APK 预装/)
    // 没预装、也不支持的引擎，不能说成「随 APK 预装」。
    expect(() => assertEngineInstallSupported('goose', 'android')).toThrowError(
      /暂不支持安装该引擎/,
    )
  })

  it('其它平台不受影响', () => {
    expect(() => assertEngineInstallSupported('claude', 'linux')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'win32')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'darwin')).not.toThrow()
  })
})

describe('canInstallEngineSeparately — 与"能不能跑"分开的判据', () => {
  it('android 只放行 claude / codex / codebuddy；pi 与未知引擎拒绝', () => {
    expect(canInstallEngineSeparately('android', 'claude')).toBe(true)
    expect(canInstallEngineSeparately('android', 'codex')).toBe(true)
    expect(canInstallEngineSeparately('android', 'codebuddy')).toBe(true)
    // Pi 随 APK 预装：放行会装到 ~/.local/bin/pi，而发现先命中 $PREFIX/bin/pi，
    // 表现为「升级成功但版本没变」。
    expect(canInstallEngineSeparately('android', 'pi')).toBe(false)
    expect(canInstallEngineSeparately('android', 'goose')).toBe(false)
    expect(canInstallEngineSeparately('android')).toBe(false)
  })

  it('其它平台可以单独安装', () => {
    expect(canInstallEngineSeparately('linux')).toBe(true)
    expect(canInstallEngineSeparately('darwin')).toBe(true)
    expect(canInstallEngineSeparately('win32')).toBe(true)
  })
})
