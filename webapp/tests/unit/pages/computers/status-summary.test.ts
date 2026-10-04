/**
 * 电脑状态人话摘要层单测
 *
 * 测试意图：把 ComputerHealthEntry 的结构化结果翻译成用户能直接读懂的
 * 一句话结论与问题清单；错误码必须人话化，不得把英文技术串漏到摘要里。
 */

import { describe, expect, it } from 'vitest'
import type { HealthIssueKey } from '@/pages/computers/resource-format'
import { listHealthPillText, summarizeStatus } from '@/pages/computers/status-summary'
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
  it('尚无检查记录（undefined）→ 「尚未检查」', () => {
    expect(summarizeStatus(undefined)).toEqual({
      headline: '尚未检查',
      tone: 'muted',
      issues: [],
    })
  })

  it('加载中 → 「正在检查」', () => {
    expect(summarizeStatus(makeEntry({ loading: true, reachability: 'loading' }))).toEqual({
      headline: '正在检查',
      tone: 'muted',
      issues: [],
    })
  })

  it('从未检查 → 「尚未检查」', () => {
    expect(
      summarizeStatus(makeEntry({ reachability: 'unknown', health: null, fetchedAt: null })),
    ).toEqual({ headline: '尚未检查', tone: 'muted', issues: [] })
  })

  it('离线 → 「电脑离线」，不展示过期的旧快照问题', () => {
    const summary = summarizeStatus(
      makeEntry({
        reachability: 'offline',
        errorCode: 'ComputerOffline',
        error: '电脑离线',
        health: healthWith('disk-full'),
      }),
    )
    expect(summary).toEqual({ headline: '电脑离线', tone: 'muted', issues: [] })
  })

  it('Server 错误按类型人话化，不泄漏英文技术串', () => {
    expect(
      summarizeStatus(makeEntry({ reachability: 'error', errorCode: 'ComputerNotFound' })),
    ).toEqual({ headline: '电脑不存在或已删除', tone: 'muted', issues: [] })

    expect(
      summarizeStatus(
        makeEntry({ reachability: 'error', errorCode: 'Timeout', error: 'request timed out' }),
      ).headline,
    ).toBe('无法获取状态')
    expect(
      summarizeStatus(
        makeEntry({ reachability: 'error', errorCode: 'Timeout', error: 'request timed out' }),
      ).issues,
    ).not.toContain('request timed out')
  })

  it('在线但资源信息不可用 → 明确说明而不是假装正常', () => {
    expect(summarizeStatus(makeEntry({ health: null }))).toEqual({
      headline: '在线，但资源信息不可用',
      tone: 'attention',
      issues: [],
    })
  })

  it('unmonitored → 灰色「会话未监控」', () => {
    expect(
      summarizeStatus(makeEntry({ health: { level: 'unmonitored', text: '', issueKeys: [] } })),
    ).toEqual({ headline: '会话未监控', tone: 'muted', issues: [] })
  })

  it('host-memory-high → 「需要处理」+「内存占用过高」', () => {
    expect(
      summarizeStatus(
        makeEntry({ health: { level: 'critical', text: '', issueKeys: ['host-memory-high'] } }),
      ),
    ).toEqual({ headline: '需要处理', tone: 'danger', issues: ['内存占用过高'] })
  })

  it('健康 → 「运行正常」', () => {
    expect(summarizeStatus(makeEntry())).toEqual({
      headline: '运行正常',
      tone: 'ok',
      issues: [],
    })
  })

  it('critical 键 → 「需要处理」+ 人话问题列表（多来源合并）', () => {
    const summary = summarizeStatus(
      makeEntry({
        health: healthWith('sessions-throttled', 'memory-pressure'),
      }),
    )
    expect(summary.headline).toBe('需要处理')
    expect(summary.tone).toBe('danger')
    expect(summary.issues).toEqual(['有任务正被系统限制', '内存压力过大'])
  })

  it('busy 键 → 「需要关注」+ 人话问题列表', () => {
    const summary = summarizeStatus(
      makeEntry({ health: { level: 'busy', text: '', issueKeys: ['disk-tight'] } }),
    )
    expect(summary.headline).toBe('需要关注')
    expect(summary.tone).toBe('attention')
    expect(summary.issues).toEqual(['磁盘空间紧张'])
  })
})

describe('listHealthPillText', () => {
  it('canonical 离线：资源健康无数据（在线状态由独立的在线标识表达）', () => {
    expect(listHealthPillText({ reachability: 'offline' }, undefined)).toEqual({
      tone: 'muted',
      text: '无数据',
    })
  })

  it('canonical 在线使用健康摘要的问题清单', () => {
    const entry = makeEntry({
      reachability: 'online',
      health: { level: 'busy', text: '', issueKeys: ['memory-pressure', 'io-pressure'] },
    })
    expect(listHealthPillText({ reachability: 'online' }, entry)).toEqual({
      tone: 'attention',
      text: '需要关注',
    })
  })

  it('canonical 未知时用健康检查结果兜底', () => {
    expect(listHealthPillText({ reachability: 'unknown' }, makeEntry())).toEqual({
      tone: 'ok',
      text: '运行正常',
    })
  })
})
