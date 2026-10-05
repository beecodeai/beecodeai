/**
 * 电脑状态人话摘要层
 *
 * 把 ComputerHealthEntry 的结构化结果翻译成用户能直接读懂的一句话结论
 * 与问题清单；列表页状态 pill、详情页结论横幅共用，避免各页自造文案。
 */

import type { Computer } from '@/lib/schemas/computers-api'
import type { HealthIssueKey } from '@/pages/computers/resource-format'
import type { ComputerHealthEntry } from '@/services/computer-store'

export type StatusTone = 'ok' | 'attention' | 'danger' | 'offline' | 'muted'

export interface ComputerStatusSummary {
  /** 一句话主结论 */
  headline: string
  /** 结论色调档位：正常 / 紧张 / 不足 / 离线 / 中性 */
  tone: StatusTone
  /** 具体问题的人话短语；空数组表示无问题 */
  issues: string[]
}

/** 状态色调样式：列表 pill、详情横幅、详情页状态 chip 共用，保证同一状态同色 */
export const STATUS_TONE_STYLE: Record<StatusTone, { bg: string; text: string }> = {
  ok: { bg: 'bg-emerald-500/10', text: 'text-emerald-700' },
  attention: { bg: 'bg-yellow-500/15', text: 'text-yellow-700' },
  danger: { bg: 'bg-destructive/10', text: 'text-destructive' },
  offline: { bg: 'bg-purple-500/10', text: 'text-purple-700' },
  muted: { bg: 'bg-muted', text: 'text-muted-foreground' },
}

const ISSUE_PHRASES: Record<HealthIssueKey, string> = {
  'host-memory-tight': '内存占用偏高',
  'host-memory-high': '内存占用过高',
  'disk-unreadable': '磁盘信息不可读取',
  'disk-full': '磁盘空间不足',
  'disk-tight': '磁盘空间紧张',
  'btrfs-metadata': '存储元数据余量不足',
  'sessions-throttled': '有任务正被系统限制',
  'memory-pressure': '内存压力过大',
  'io-pressure': '磁盘读写压力过大',
  'cpu-overheat-critical': 'CPU 温度过高',
  'cpu-overheat-warning': 'CPU 温度偏高',
  'near-cpu-limit': '任务接近 CPU 配额上限',
}

/** 把一次健康检查结果压缩成「一句话结论 + 人话问题列表」 */
export function summarizeStatus(entry: ComputerHealthEntry | undefined): ComputerStatusSummary {
  if (!entry) return { headline: '状态未知', tone: 'muted', issues: [] }
  // 首次加载（无历史数据）仍有「正在检查」结论，避免资源监控页横幅闪「状态未知」
  if (entry.loading && entry.fetchedAt === null) {
    return { headline: '正在检查', tone: 'muted', issues: [] }
  }
  if (entry.reachability === 'unknown' || entry.reachability === 'error') {
    return { headline: '状态未知', tone: 'muted', issues: [] }
  }
  if (entry.reachability === 'offline') return { headline: '离线', tone: 'offline', issues: [] }
  if (!entry.health) return { headline: '状态未知', tone: 'muted', issues: [] }

  const issues = entry.health.issueKeys.map((key) => ISSUE_PHRASES[key])
  if (entry.health.level === 'critical') return { headline: '资源不足', tone: 'danger', issues }
  if (entry.health.level === 'busy') return { headline: '资源紧张', tone: 'attention', issues }
  return { headline: '运行正常', tone: 'ok', issues: [] }
}

/** 电脑是否确认离线：Server 投影或本地检查任一确认 */
function isComputerOffline(
  computer: Pick<Computer, 'reachability'>,
  entry: ComputerHealthEntry | undefined,
): boolean {
  return computer.reachability === 'offline' || entry?.reachability === 'offline'
}

/**
 * 列表行运行状态：右上 pill 是卡片唯一状态。
 * 首次加载还没有结论时返回 null（不显示），避免闪一下「状态未知」。
 */
export function listComputerStatus(
  computer: Pick<Computer, 'reachability'>,
  entry: ComputerHealthEntry | undefined,
): { tone: StatusTone; text: string } | null {
  if (isComputerOffline(computer, entry)) return { tone: 'offline', text: '离线' }
  if (!entry || (entry.loading && entry.fetchedAt === null)) return null
  const summary = summarizeStatus(entry)
  return { tone: summary.tone, text: summary.headline }
}
