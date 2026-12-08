import { describe, expect, it } from 'vitest'
import { phantomGuardText } from '@/pages/local/shared'

/**
 * 「解除后台进程限制」一行的文案：先分「能不能直接改」，再按不可写的原因各给一句。
 * 三个原因对应三种用户动作——启动服务、重新配对、打开无线调试，不能混成一句。
 */
describe('解除后台进程限制的说明', () => {
  const base = {
    enabled: false,
    busy: false,
    turningOn: false,
    writable: true,
    adbState: 'connected' as const,
    paired: true,
    serviceRunning: true,
  }

  it('关：说清数量限制、被结束和掉线', () => {
    expect(phantomGuardText(base)).toBe('系统限制后台进程数量，超出时会结束它们，本机服务可能掉线')
  })

  it('开：限定在数量限制这一条，并写明卸载后仍保持', () => {
    expect(phantomGuardText({ ...base, enabled: true })).toBe(
      '限制已解除，本机后台进程不会因此被结束；卸载 App 后仍保持',
    )
  })

  it('执行中按方向给文案，且带省略号', () => {
    expect(phantomGuardText({ ...base, busy: true, turningOn: true })).toBe('正在解除…')
    expect(phantomGuardText({ ...base, enabled: true, busy: true, turningOn: false })).toBe(
      '正在恢复…',
    )
  })

  it('不可写：服务没在跑时先说启动服务，不扯无线调试', () => {
    expect(phantomGuardText({ ...base, writable: false, serviceRunning: false })).toBe(
      '启动服务后才能设置',
    )
  })

  it('不可写：配对失效时让用户重新配对，而不是只说打开无线调试', () => {
    expect(phantomGuardText({ ...base, writable: false, adbState: 'needs_pair' })).toBe(
      '配对已失效，需要重新配对',
    )
  })

  it('不可写：配对过只是无线调试没开，只提示打开无线调试', () => {
    expect(phantomGuardText({ ...base, writable: false, adbState: 'off' })).toBe(
      '打开「无线调试」后才能设置',
    )
    expect(phantomGuardText({ ...base, writable: false, adbState: 'disconnected' })).toBe(
      '打开「无线调试」后才能设置',
    )
  })

  it('不可写：没配对过才要求配对', () => {
    expect(phantomGuardText({ ...base, writable: false, adbState: 'off', paired: false })).toBe(
      '需要开启「无线调试」并配对后才能设置',
    )
  })

  it('开着的时候不看通道状态：状态是准确的', () => {
    expect(phantomGuardText({ ...base, enabled: true, writable: false, adbState: 'off' })).toBe(
      '限制已解除，本机后台进程不会因此被结束；卸载 App 后仍保持',
    )
  })
})
