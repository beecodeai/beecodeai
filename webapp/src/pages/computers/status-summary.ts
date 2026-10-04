/**
 * 电脑状态人话摘要层
 *
 * 把 ComputerHealthEntry 的结构化结果翻译成用户能直接读懂的一句话结论
 * 与问题清单；列表页副标题与详情页结论横幅共用，避免各页自造文案。
 */

import type { Computer } from '@/lib/schemas/computers-api'
import type { HealthIssueKey } from '@/pages/computers/resource-format'
import type { ComputerHealthEntry } from '@/services/computer-store'

export type StatusTone = 'ok' | 'attention' | 'danger' | 'muted'

export interface ComputerStatusSummary {
  /** 一句话主结论 */
  headline: string
  /** 结论色调档位：正常 / 需要关注 / 需要处理 / 中性 */
  tone: StatusTone
  /** 具体问题的人话短语；空数组表示无问题 */
  issues: string[]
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

const ERROR_HEADLINES: Record<string, string> = {
  ComputerNotFound: '电脑不存在或已删除',
  ComputerDeleted: '电脑已被删除',
}

/** 把一次健康检查结果压缩成「一句话结论 + 人话问题列表」 */
export function summarizeStatus(entry: ComputerHealthEntry | undefined): ComputerStatusSummary {
  if (!entry) return { headline: '尚未检查', tone: 'muted', issues: [] }
  if (entry.loading) return { headline: '正在检查', tone: 'muted', issues: [] }
  if (entry.reachability === 'unknown') return { headline: '尚未检查', tone: 'muted', issues: [] }
  if (entry.reachability === 'offline') return { headline: '电脑离线', tone: 'muted', issues: [] }
  if (entry.reachability === 'error') {
    return {
      headline: ERROR_HEADLINES[entry.errorCode ?? ''] ?? '无法获取状态',
      tone: 'muted',
      issues: [],
    }
  }
  if (!entry.health) {
    return { headline: '在线，但资源信息不可用', tone: 'attention', issues: [] }
  }
  if (entry.health.level === 'unmonitored') {
    return { headline: '会话未监控', tone: 'muted', issues: [] }
  }

  const issues = entry.health.issueKeys.map((key) => ISSUE_PHRASES[key])
  if (issues.length > 0 && entry.health.level === 'critical') {
    return { headline: '需要处理', tone: 'danger', issues }
  }
  if (issues.length > 0) {
    return { headline: '需要关注', tone: 'attention', issues }
  }
  if (entry.health.level !== 'ok') {
    // 有分档却没有结构化键：不应发生，但摘要必须仍给出明确结论而非空白
    return { headline: '需要关注', tone: 'attention', issues: [entry.health.text] }
  }
  return { headline: '运行正常', tone: 'ok', issues: [] }
}

/**
 * 列表行资源健康 pill：只表达资源健康，不混合在线语义。
 *
 * 电脑不可达（Server 投影或本地检查任一确认离线）时资源健康无数据；
 * 在线状态由独立的在线标识（圆点+文字）表达。
 */
export function listHealthPillText(
  computer: Pick<Computer, 'reachability'>,
  entry: ComputerHealthEntry | undefined,
): { tone: StatusTone; text: string } {
  if (computer.reachability === 'offline' || entry?.reachability === 'offline') {
    return { tone: 'muted', text: '无数据' }
  }
  const summary = summarizeStatus(entry)
  return { tone: summary.tone, text: summary.headline }
}

/** 列表行在线状态：综合 Server canonical 投影与本地健康检查 */
export function listOnlineState(
  computer: Pick<Computer, 'reachability'>,
  entry: ComputerHealthEntry | undefined,
): '在线' | '离线' | '状态未知' {
  if (computer.reachability === 'online' || entry?.reachability === 'online') return '在线'
  if (computer.reachability === 'offline' || entry?.reachability === 'offline') return '离线'
  return '状态未知'
}
