/**
 * 系统资源页 — 纯展示逻辑（可测）
 *
 * 把 daemon/resource 的原始字段换算为展示用的语义值：
 * 健康分档、排序、颜色、格式化。组件只消费，不含逻辑。
 */

import type {
  BtrfsHealth,
  BtrfsSubvolumes,
  DaemonResource,
  DaemonResourceSession,
  PsiLevel,
} from '@/lib/schemas/computer-capabilities'

const GB = 1024 * 1024 * 1024
const MB = 1024 * 1024
const KB = 1024

/** 字节 → 人类可读 */
export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= MB) return `${Math.round(bytes / MB)} MB`
  return `${Math.round(bytes / KB)} KB`
}

/** 字节/秒 → 人类可读速率 */
export function formatBps(bps: number): string {
  if (bps >= MB) return `${(bps / MB).toFixed(1)} MB/s`
  if (bps >= KB) return `${Math.round(bps / KB)} KB/s`
  return `${Math.round(bps)} B/s`
}

/** 核数 → 一位小数 */
export function formatCores(cores: number): string {
  return cores.toFixed(1)
}

/** uptime 秒 → 人类可读 */
export function formatUptime(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${h}h ${m}m`
}

/** 相对时间：数据快照的年龄（无网络轮询，仅提示时效） */
export function formatAgo(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 5) return '刚刚'
  if (sec < 60) return `${sec} 秒前`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min} 分钟前`
  return `${Math.floor(min / 60)} 小时前`
}

/** 占用比例 → 进度条颜色（与旧内存视图阈值一致） */
export function barColor(pct: number): string {
  if (pct > 0.8) return 'bg-destructive'
  if (pct > 0.5) return 'bg-yellow-500'
  return 'bg-primary'
}

/** PSI 分档 → 圆点颜色 */
export function psiDotColor(level: PsiLevel): string {
  if (level === 'critical') return 'bg-destructive'
  if (level === 'warning') return 'bg-yellow-500'
  return 'bg-emerald-500'
}

export function psiLabel(level: PsiLevel): string {
  if (level === 'critical') return '高压'
  if (level === 'warning') return '紧张'
  return '正常'
}

/** 内核 hwmon 统一以毫摄氏度返回。 */
export function formatTemperature(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '不可读取'
  return `${(value / 1000).toFixed(1)}°C`
}

export function btrfsHealthSummary(health: BtrfsHealth): string {
  if (health.status === 'not_btrfs') return '非 BTRFS'
  if (health.status === 'unavailable') return `不可读取：${health.error}`
  const status = health.status === 'ok' ? '正常' : health.status === 'warning' ? '预警' : '危险'
  const runway = health.metadataRunway
  return `${status} · ${runway.chunks.toFixed(1)} chunks · 当前 ${runway.currentChunks.toFixed(1)} + 可扩 ${runway.expandableChunks}`
}

export function btrfsSubvolumeSummary(subvolumes: BtrfsSubvolumes): string {
  if (subvolumes.status === 'unavailable') return `不可读取：${subvolumes.error}`
  return `总计 ${subvolumes.total} · Task 树 ${subvolumes.task} · 嵌套 ${subvolumes.nested} · 过期残留 ${subvolumes.expiredClosed}`
}

// ── 健康分档 ─────────────────────────────────────────────────────────

export type HealthLevel = 'ok' | 'busy' | 'critical' | 'degraded'

/** 结构化问题键：deriveHealth 的判定结果，供人话摘要层（status-summary）消费 */
export type HealthIssueKey =
  | 'disk-unreadable'
  | 'disk-full'
  | 'disk-tight'
  | 'btrfs-metadata'
  | 'sessions-throttled'
  | 'memory-pressure'
  | 'io-pressure'
  | 'cpu-overheat-critical'
  | 'cpu-overheat-warning'
  | 'near-cpu-limit'
  | 'subvolume-residue'

export interface HealthStatus {
  level: HealthLevel
  text: string
  /** 本次判定命中的问题键；正常运行时为空数组 */
  issueKeys: HealthIssueKey[]
}

/** CPU 是否接近配额（>80%），用于"资源紧张"判定 */
function nearCpuLimit(s: DaemonResourceSession): boolean {
  return s.isolation === 'cgroup' && s.cpu.quotaCores > 0 && s.cpu.cores / s.cpu.quotaCores > 0.8
}

/**
 * 从资源快照派生整体健康状态（顶部横幅用）。
 *
 * 优先级：全局降级 > 熔断/高压 > 紧张 > 正常。
 */
export function deriveHealth(r: DaemonResource): HealthStatus {
  if (r.disk.status === 'unavailable') {
    return {
      level: 'critical',
      text: `磁盘容量不可读取：${r.disk.error}`,
      issueKeys: ['disk-unreadable'],
    }
  }
  if (r.disk.status === 'critical') {
    return {
      level: 'critical',
      text: `磁盘空间不足（已使用 ${r.disk.usedPercent}%）`,
      issueKeys: ['disk-full'],
    }
  }
  if (r.btrfs.health.status === 'critical') {
    return {
      level: 'critical',
      text: `BTRFS 元数据安全余量不足（${r.btrfs.health.metadataRunway.chunks.toFixed(1)} chunks）`,
      issueKeys: ['btrfs-metadata'],
    }
  }
  const interrupted = r.sessions.filter((s) => s.breaker.state === 'interrupted').length
  const memCritical = r.guard.psi.memory === 'critical'
  const ioCritical = r.guard.psi.io === 'critical'

  if (interrupted > 0 || memCritical || ioCritical) {
    const parts: string[] = []
    const issueKeys: HealthIssueKey[] = []
    if (interrupted > 0) {
      parts.push(`${interrupted} 个会话正被系统压制`)
      issueKeys.push('sessions-throttled')
    }
    if (memCritical) {
      parts.push('内存高压')
      issueKeys.push('memory-pressure')
    }
    if (ioCritical) {
      parts.push('IO 高压')
      issueKeys.push('io-pressure')
    }
    return { level: 'critical', text: parts.join(' · '), issueKeys }
  }

  const cpu = r.thermal.sensors.find((sensor) => sensor.category === 'cpu')
  if (cpu?.status === 'critical') {
    return {
      level: 'critical',
      text: `CPU 温度过高（${formatTemperature(cpu.inputMillicelsius)}）`,
      issueKeys: ['cpu-overheat-critical'],
    }
  }
  if (r.disk.status === 'warning') {
    return {
      level: 'busy',
      text: `磁盘空间紧张（已使用 ${r.disk.usedPercent}%）`,
      issueKeys: ['disk-tight'],
    }
  }
  if (r.btrfs.health.status === 'warning') {
    return {
      level: 'busy',
      text: `BTRFS 元数据安全余量偏低（${r.btrfs.health.metadataRunway.chunks.toFixed(1)} chunks）`,
      issueKeys: ['btrfs-metadata'],
    }
  }
  if (cpu?.status === 'warning') {
    return {
      level: 'busy',
      text: `CPU 温度偏高（${formatTemperature(cpu.inputMillicelsius)}）`,
      issueKeys: ['cpu-overheat-warning'],
    }
  }

  if (r.guard.psi.memory !== 'ok' || r.guard.psi.io !== 'ok' || r.sessions.some(nearCpuLimit)) {
    const issueKeys: HealthIssueKey[] = []
    if (r.guard.psi.memory !== 'ok') issueKeys.push('memory-pressure')
    if (r.guard.psi.io !== 'ok') issueKeys.push('io-pressure')
    if (r.sessions.some(nearCpuLimit)) issueKeys.push('near-cpu-limit')
    return { level: 'busy', text: '资源紧张', issueKeys }
  }

  if (
    r.btrfs.subvolumes.status === 'ok' &&
    (r.btrfs.subvolumes.nested > 0 || r.btrfs.subvolumes.expiredClosed > 0)
  ) {
    return {
      level: 'busy',
      text: `Task 子卷生命周期异常（嵌套 ${r.btrfs.subvolumes.nested} · 过期残留 ${r.btrfs.subvolumes.expiredClosed}）`,
      issueKeys: ['subvolume-residue'],
    }
  }

  if (r.isolation === 'noop') {
    return { level: 'ok', text: '运行正常 · 未启用 cgroup 隔离', issueKeys: [] }
  }

  return {
    level: 'ok',
    text: `运行正常 · 隔离生效 · ${r.activeSessionCount} 个会话`,
    issueKeys: [],
  }
}

/** 会话排序：熔断中置顶，其余按内存占用降序 */
export function sortSessions(sessions: DaemonResourceSession[]): DaemonResourceSession[] {
  return [...sessions].sort((a, b) => {
    const ai = a.breaker.state === 'interrupted' ? 1 : 0
    const bi = b.breaker.state === 'interrupted' ? 1 : 0
    if (ai !== bi) return bi - ai
    return b.memory.currentBytes - a.memory.currentBytes
  })
}
