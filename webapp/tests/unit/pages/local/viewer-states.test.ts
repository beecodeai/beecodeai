import { describe, expect, it } from 'vitest'
import { adbDescription, browserInfo, needsDeviceControl, screenInfo } from '@/pages/local/shared'

describe('虚拟屏幕入口', () => {
  it('设备控制已连接时按屏的状态显示', () => {
    expect(screenInfo('off', 'connected')).toEqual({
      label: '未打开',
      tone: 'idle',
      description: '智能体在这块屏里操作 App，不占你的屏幕。',
      hint: '智能体开始操作后，这里会显示画面。',
    })
    expect(screenInfo('on', 'connected')).toEqual({
      label: '已打开',
      tone: 'ok',
      description: '这块屏已打开，智能体操作时你能看到。',
      hint: '',
    })
    expect(screenInfo('unsupported', 'connected')).toEqual({
      label: '当前系统不支持',
      tone: 'warn',
      description: '需要 Android 13 及以上。',
      hint: '这台手机的系统版本不支持虚拟屏幕。',
    })
  })

  it('设备控制没连上时各状态各给各的下一步', () => {
    expect(needsDeviceControl('off')).toBe('先在上一行开启设备控制。')
    expect(needsDeviceControl('disabled')).toBe('先在上一行开启设备控制。')
    expect(needsDeviceControl('disconnected')).toBe('先等设备控制自动重试；一直连不上可重新配对。')
    expect(needsDeviceControl('searching')).toBe('先等设备控制连上。')
    expect(needsDeviceControl('needs_pair')).toBe('先在上一行重新配对。')
    expect(needsDeviceControl('waiting_pair')).toBe('先在上一行完成配对。')
    expect(needsDeviceControl('not_ready')).toBe('先按上一行的提示启动本机服务。')
    // 接入器模式没有「本机服务」：同一状态要说对话入口，否则用户找不到这个动作。
    expect(needsDeviceControl('not_ready', 'daemon')).toBe('先按上一行的提示启动接入器。')

    for (const device of [
      'off',
      'disabled',
      'disconnected',
      'searching',
      'needs_pair',
      'waiting_pair',
      'not_ready',
    ] as const) {
      const info = screenInfo('on', device)
      expect(info.label).toBe('需要设备控制')
      expect(info.tone).toBe('idle')
      expect(info.description).toBe(needsDeviceControl(device))
      expect(info.hint).toBe(info.description)
    }
  })
})

describe('浏览器入口', () => {
  it('五种状态各有标签、状态点和说明', () => {
    expect(browserInfo('idle')).toEqual({
      label: '未运行',
      tone: 'idle',
      description: '智能体可以在这里打开网页，不占你的屏幕。',
      hint: '智能体打开网页后，这里会显示画面。',
    })
    expect(browserInfo('running')).toEqual({
      label: '已打开',
      tone: 'ok',
      description: '浏览器已打开，智能体打开网页时你能看到。',
      hint: '',
    })
    expect(browserInfo('starting')).toEqual({
      label: '正在启动',
      tone: 'warn',
      description: '浏览器正在启动，完成后可以查看。',
      hint: '浏览器正在启动，完成后这里会显示画面。',
    })
    expect(browserInfo('unavailable')).toEqual({
      label: '不可用',
      tone: 'bad',
      description: '浏览器没有启动。智能体使用时会自动启动。',
      hint: '浏览器没有启动。智能体使用时会自动启动。',
    })
    expect(browserInfo('unsupported')).toEqual({
      label: '当前系统不支持',
      tone: 'warn',
      description: '需要 Android 9 及以上。',
      hint: '这台手机的系统版本不支持浏览器控制。',
    })
  })
})

describe('设备控制的 not_ready 说明', () => {
  it('接入器正在启动时不再让用户「先启动接入器」', () => {
    expect(adbDescription('not_ready', 'daemon', false, true)).toBe(
      '接入器正在启动，运行环境就绪后才能用设备控制。',
    )
  })

  it('接入器已停时仍指向启动动作，本机服务模式文案不变', () => {
    expect(adbDescription('not_ready', 'daemon', false, false)).toBe(
      '先启动接入器，运行环境就绪后才能用设备控制。',
    )
    expect(adbDescription('not_ready', 'server', false, true)).toBe(
      '先启动本机服务，运行环境就绪后才能用设备控制。',
    )
  })
})
