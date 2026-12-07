import { describe, expect, it } from 'vitest'
import { adbAction, adbDescription, adbInfo, needsDeviceControl } from '@/pages/local/shared'

describe('设备控制状态映射', () => {
  it('新状态有标签和动作', () => {
    expect(adbInfo('searching').label).toBe('连接中')
    expect(adbInfo('needs_pair').label).toBe('需要配对')
    expect(adbAction('searching')).toBeNull()
    expect(adbAction('needs_pair')).toBe('重新配对')
    expect(adbAction('disconnected')).toBe('重新配对')
    expect(adbAction('off')).toBe('开启无线调试')
    expect(adbAction('waiting_pair')).toBe('继续配对')
    expect(adbAction('connected')).toBe('关闭')
  })

  it('失败态只保留重新配对，不回到旧检测文案', () => {
    expect(adbDescription('disconnected')).toContain('正在自动重试')
    expect(adbDescription('disconnected')).toContain('重新配对')
    expect(adbDescription('disconnected')).not.toContain('点检测')
    expect(adbDescription('needs_pair')).toContain('配对已失效')
    expect(needsDeviceControl('needs_pair')).toContain('重新配对')
    expect(needsDeviceControl('searching')).toContain('等设备控制连上')
  })

  it('曾配对过的未开启状态补重启提醒', () => {
    expect(adbDescription('off')).not.toContain('重启')
    expect(adbDescription('off', 'server', true)).toContain('手机重启后系统会关闭无线调试')
  })
})
