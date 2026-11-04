import { describe, expect, it } from 'vitest'
import { assertEngineInstallSupported } from '../../src/runtime/engine-install-support'

describe('assertEngineInstallSupported — 手机服务端版只预装 Pi', () => {
  it('android 拒绝安装 pi 之外的引擎，并说明原因', () => {
    expect(() => assertEngineInstallSupported('claude', 'android')).toThrowError(/仅支持 Pi/)
    expect(() => assertEngineInstallSupported('deepseekharness', 'android')).toThrowError(/仅支持 Pi/)
  })

  it('android 上 pi 自己可以装（升级/重装）', () => {
    expect(() => assertEngineInstallSupported('pi', 'android')).not.toThrow()
  })

  it('其它平台不受影响', () => {
    expect(() => assertEngineInstallSupported('claude', 'linux')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'win32')).not.toThrow()
    expect(() => assertEngineInstallSupported('claude', 'darwin')).not.toThrow()
  })
})
