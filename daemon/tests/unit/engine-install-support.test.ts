import { describe, expect, it } from 'vitest'
import { assertEngineInstallSupported } from '../../src/runtime/engine-install-support'

describe('assertEngineInstallSupported — 手机服务端版只预装 Pi', () => {
  it('android 拒绝安装其它引擎，并说明原因', () => {
    expect(() => assertEngineInstallSupported('android')).toThrowError(/仅支持 Pi/)
  })

  it('其它平台不受影响', () => {
    expect(() => assertEngineInstallSupported('linux')).not.toThrow()
    expect(() => assertEngineInstallSupported('win32')).not.toThrow()
    expect(() => assertEngineInstallSupported('darwin')).not.toThrow()
  })
})
