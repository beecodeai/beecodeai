/**
 * 电脑状态人话摘要层单测
 *
 * 测试意图：把 ComputerHealthEntry 的结构化结果翻译成用户能直接读懂的
 * 一句话结论与问题清单；列表 pill 与详情横幅共用同一结论。
 */

import { describe, expect, it } from 'vitest'
import type { HealthIssueKey } from '@/pages/computers/resource-format'
import { listComputerStatus, summarizeStatus } from '@/pages/computers/status-summary'
import type { ComputerHealthEntry } from '@/services/computer-store'

function makeEntry(over: Partial<ComputerHealthEntry> = {}): ComputerHealthEntry {
  return {
    reachability: 'online',
    resource: null,
    health: { level: 'ok', text: '运行正常 · 隔离生效 · 0 个会话', issueKeys: [] },
    errorCode: null,
    error: null,
    fetchedAt: 1,
    loading: false,
    ...over,
  }
}

function healthWith(...keys: HealthIssueKey[]) {
  return {
    level: keys.length > 0 ? ('critical' as const) : ('ok' as const),
    text: '',
    issueKeys: keys,
  }
}

describe('summarizeStatus', () => {
  it('尚无检查记录（undefined）→ 「状态未知」', () => {
    expect(summarizeStatus(undefined)).toEqual({ headline: '状态未知', tone: 'muted', issues: [] })
  })

  it('首次加载（无历史数据）→ 「正在检查」', () => {
    expect(
      summarizeStatus(makeEntry({ loading: true, reachability: 'loading', fetchedAt: null })),
    ).toEqual({
      headline: '正在检查',
      tone: 'muted',
      issues: [],
    })
  })

  it('刷新（已有历史数据）沿用上次结论，不闪「正在检查」', () => {
    expect(summarizeStatus(makeEntry({ loading: true })).headline).toBe('运行正常')
  })

  it('从未检查 → 「状态未知」', () => {
    expect(
      summarizeStatus(makeEntry({ reachability: 'unknown', health: null, fetchedAt: null })),
    ).toEqual({ headline: '状态未知', tone: 'muted', issues: [] })
  })

  it('离线 → 紫色「离线」，不展示过期的旧快照问题', () => {
    expect(
      summarizeStatus(
        makeEntry({
          reachability: 'offline',
          errorCode: 'ComputerOffline',
          error: '电脑离线',
          health: healthWith('disk-full'),
        }),
      ),
    ).toEqual({ headline: '离线', tone: 'offline', issues: [] })
  })

  it('Server 错误不泄漏英文技术串，统一「状态未知」', () => {
    const summary = summarizeStatus(
      makeEntry({ reachability: 'error', errorCode: 'Timeout', error: 'request timed out' }),
    )
    expect(summary).toEqual({ headline: '状态未知', tone: 'muted', issues: [] })
    expect(summary.issues).not.toContain('request timed out')
  })

  it('在线但资源信息不可用 → 「状态未知」', () => {
    expect(summarizeStatus(makeEntry({ health: null }))).toEqual({
      headline: '状态未知',
      tone: 'muted',
      issues: [],
    })
  })

  it('critical 键 → 「资源不足」+ 人话问题列表', () => {
    expect(
      summarizeStatus(
        makeEntry({ health: { level: 'critical', text: '', issueKeys: ['host-memory-high'] } }),
      ),
    ).toEqual({ headline: '资源不足', tone: 'danger', issues: ['内存占用过高'] })
  })

  it('busy 键 → 「资源紧张」+ 人话问题列表', () => {
    const summary = summarizeStatus(
      makeEntry({ health: { level: 'busy', text: '', issueKeys: ['disk-tight'] } }),
    )
    expect(summary.headline).toBe('资源紧张')
    expect(summary.tone).toBe('attention')
    expect(summary.issues).toEqual(['磁盘空间紧张'])
  })

  it('健康 → 「运行正常」', () => {
    expect(summarizeStatus(makeEntry())).toEqual({ headline: '运行正常', tone: 'ok', issues: [] })
  })
})

describe('listComputerStatus', () => {
  it('canonical 离线 → 紫色「离线」', () => {
    expect(listComputerStatus({ reachability: 'offline' }, undefined)).toEqual({
      tone: 'offline',
      text: '离线',
    })
  })

  it('canonical 在线使用健康摘要', () => {
    const entry = makeEntry({
      reachability: 'online',
      health: { level: 'busy', text: '', issueKeys: ['memory-pressure', 'io-pressure'] },
    })
    expect(listComputerStatus({ reachability: 'online' }, entry)).toEqual({
      tone: 'attention',
      text: '资源紧张',
    })
  })

  it('canonical 未知时用健康检查结果兜底', () => {
    expect(listComputerStatus({ reachability: 'unknown' }, makeEntry())).toEqual({
      tone: 'ok',
      text: '运行正常',
    })
  })

  it('首次加载（无历史数据）→ null，不闪「状态未知」', () => {
    expect(
      listComputerStatus({ reachability: 'online' }, makeEntry({ loading: true, fetchedAt: null })),
    ).toBeNull()
  })
})
