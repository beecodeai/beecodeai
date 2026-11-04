import { describe, expect, it } from 'vitest'
import { assertEngineInstallSupported } from '../../src/runtime/engine-install-support'

describe('assertEngineInstallSupported — Android 上引擎随 APK 更新', () => {
  it('android 拒绝安装任何引擎，并说明原因', () => {
    expect(() => assertEngineInstallSupported('claude', 'android')).toThrowError(/随 APK 更新/)
    expect(() => assertEngineInstallSupported('deepseekharness', 'android')).toThrowError(/随 APK 更新/)
  })

  it('android 上 pi 也不单独安装（引擎随 APK 更新，装到 ~/.local 不会被用到）', () => {
    expect(() => assertEngineInstallSupported('pi', 'android')).toThrowError(/随 APK 更新/)
  })

  it('其它平台不受影响', () => {
    expect(() => assertEngineInstallSupported('claude', 'linux')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'win32')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'darwin')).not.toThrow()
  })
})
