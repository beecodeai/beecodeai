/**
 * 电脑在线状态唯一判据单测。
 *
 * 关键语义：是否安装看「曾否见过」（reachability unknown = 从未安装），
 * 不看 installedBuildId（开发构建可为 null，不能当未安装）。
 */
import { describe, expect, it } from 'vitest'
import { computerPresence, computerPresenceLabel } from '@/pages/computers/computer-presence'

describe('computerPresence', () => {
  it('从未见过（reachability unknown）→ 未安装，即使 status 已加载', () => {
    expect(computerPresence({ reachability: 'unknown' }, null)).toBe('uninstalled')
    expect(computerPresence({ reachability: 'unknown' }, { online: false })).toBe('uninstalled')
  })

  it('在线：status.online 为 true 即在线，与 installedBuildId 无关', () => {
    expect(computerPresence({ reachability: 'online' }, { online: true })).toBe('online')
    // 中心 reachability 还是 unknown（stale）时，以 status 为准
    expect(computerPresence({ reachability: 'unknown' }, { online: true })).toBe('online')
  })

  it('见过但不在线 → 离线', () => {
    expect(computerPresence({ reachability: 'offline' }, { online: false })).toBe('offline')
    // 中心 stale 说 online，但 status 说不在线 → 离线
    expect(computerPresence({ reachability: 'online' }, { online: false })).toBe('offline')
  })

  it('status 未加载：回退中心实体 reachability', () => {
    expect(computerPresence({ reachability: 'unknown' }, null)).toBe('uninstalled')
    expect(computerPresence({ reachability: 'online' }, null)).toBe('online')
    expect(computerPresence({ reachability: 'offline' }, null)).toBe('offline')
  })

  it('status.online 为 undefined 时按不在线处理，不误报在线', () => {
    expect(
      computerPresence({ reachability: 'offline' }, { online: undefined as unknown as boolean }),
    ).toBe('offline')
  })
})

describe('computerPresenceLabel', () => {
  it('三态文案', () => {
    expect(computerPresenceLabel('uninstalled')).toBe('未安装')
    expect(computerPresenceLabel('online')).toBe('在线')
    expect(computerPresenceLabel('offline')).toBe('离线')
  })
})
