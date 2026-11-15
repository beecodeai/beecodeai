/**
 * 系统资源页 — 纯展示逻辑（可测）
 *
 * 把 daemon/resource 的原始字段换算为展示用的语义值：
 * 健康分档、排序、颜色、格式化。组件只消费，不含逻辑。
 */

import type {
  BtrfsHealth,
  DaemonResource,
  DaemonResourceSession,
  IsolationStatus,
  PsiLevel,
  TaskCleanup,
  ThermalCategory,
  ThermalSensor,
} from '@/lib/schemas/computer-capabilities'

const GB = 1024 * 1024 * 1024
const MB = 1024 * 1024
const KB = 1024

/** 字节 → 人类可读 */
export function formatBytes(bytes: number): string {
  if (bytes >= GB) return `${(bytes / GB).toFixed(1)} GB`
  if (bytes >= MB) return `${Math.round(bytes / MB)} MB`
  if (bytes >= KB) return `${Math.round(bytes / KB)} KB`
  return `${Math.round(bytes)} B`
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

/** 数值 + 单位；与锚点同单位时省略单位，避免冗余宽度。 */
function amountWithUnit(bytes: number, anchorBytes: number): string {
  const text = formatBytes(bytes)
  const anchorUnit = formatBytes(anchorBytes).split(' ')[1]
  if (anchorUnit && text.endsWith(' ' + anchorUnit)) return text.slice(0, -(anchorUnit.length + 1))
  return text
}

/** CPU 行：当前 / 限额（系统核数）；未启用隔离时不显示限额段，缺失显示「—」。 */
export function cpuLimitText(resource: DaemonResource): string {
  const systemCpu = resource.systemCpu
  const current = systemCpu ? formatCores((systemCpu.cores * systemCpu.usedPercent) / 100) : '—'
  const system = systemCpu ? String(systemCpu.cores) : '—'
  if (resource.isolation !== 'cgroup') return `${current} 核 · 系统 ${system} 核`
  return `${current} / 限额 ${formatCores(resource.guard.limits.cpuCores)} 核（系统 ${system} 核）`
}

/** 内存行：当前 / 限额（系统总量）；未启用隔离时不显示限额段，缺失段显示「—」。 */
export function memoryLimitText(resource: DaemonResource): string {
  const memory = resource.systemMemory
  const maxBytes = resource.guard.limits.memoryMaxBytes
  const total = memory ? formatBytes(memory.totalBytes) : '—'
  if (resource.isolation !== 'cgroup') {
    const used = memory ? formatBytes(memory.totalBytes - memory.availableBytes) : '—'
    return `${used} · 系统 ${total}`
  }
  const used = memory ? amountWithUnit(memory.totalBytes - memory.availableBytes, maxBytes) : '—'
  return `${used} / 限额 ${formatBytes(maxBytes)}（系统 ${total}）`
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

/** 时长 → 人类可读（分钟 / 小时 / 天） */
export function formatDuration(ms: number): string {
  const min = Math.floor(ms / 60_000)
  if (min < 60) return `${Math.max(1, min)} 分钟`
  const hours = Math.floor(min / 60)
  if (hours < 24) return `${hours} 小时`
  return `${Math.floor(hours / 24)} 天`
}

/** 占用比例 → 进度条颜色（与旧内存视图阈值一致） */
export function barColor(pct: number): string {
  if (pct > 0.8) return 'bg-destructive'
  if (pct > 0.5) return 'bg-yellow-500'
  return 'bg-primary'
}

/** 整机内存阈值：deriveHealth 与列表容量告警共用同一口径 */
export const MEMORY_USED_WARNING_PERCENT = 90
export const MEMORY_USED_CRITICAL_PERCENT = 95

/** 按阈值给「可用容量」数字着色；正常返回空串，沿用默认灰。 */
export function usageTextColor(
  percent: number,
  warningPercent: number,
  criticalPercent: number,
): string {
  if (percent >= criticalPercent) return 'text-destructive'
  if (percent >= warningPercent) return 'text-yellow-600'
  return ''
}

/** PSI 分档 → 圆点颜色；unavailable 用灰点表示不适用 */
export function psiDotColor(level: PsiLevel): string {
  if (level === 'critical') return 'bg-destructive'
  if (level === 'warning') return 'bg-yellow-500'
  if (level === 'unavailable') return 'bg-muted-foreground/40'
  return 'bg-emerald-500'
}

export function psiLabel(level: PsiLevel): string {
  if (level === 'critical') return '高压'
  if (level === 'warning') return '紧张'
  if (level === 'unavailable') return '暂不可获取'
  return '正常'
}

/** 内核 hwmon 统一以毫摄氏度返回。 */
export function formatTemperature(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '不可读取'
  return `${(value / 1000).toFixed(1)}°C`
}

export interface FilesystemView {
  /** 文件系统行的值；unavailable 时含具体错误原因 */
  filesystem: string
  /** 元数据行的值；仅 Btrfs measured 时非空 */
  metadata: string | null
  /** 元数据行的异常档；null 表示不显示元数据行 */
  metadataLevel: 'ok' | 'warning' | 'critical' | null
}

/** 文件系统类型显示名；未知类型原样展示，缺失显示“—”。 */
const FILESYSTEM_TYPE_LABELS: Record<string, string> = {
  btrfs: 'Btrfs',
  ext2: 'ext2',
  ext3: 'ext3',
  ext4: 'ext4',
  xfs: 'XFS',
  zfs: 'ZFS',
  f2fs: 'F2FS',
  apfs: 'APFS',
  ntfs: 'NTFS',
  vfat: 'FAT32',
  exfat: 'exFAT',
  tmpfs: 'tmpfs',
  overlay: 'overlay',
}

function filesystemTypeLabel(type: string | undefined): string {
  if (!type) return '—'
  return FILESYSTEM_TYPE_LABELS[type.toLowerCase()] ?? type
}

/**
 * 文件系统 / 元数据两行的展示值。
 *
 * measured：文件系统 Btrfs + 元数据余量；not_btrfs：只显示真实类型；
 * unavailable：类型未知，文件系统行显示「不可读取 · 原因」，不显示元数据行。
 */
/** 隔离降级原因代码 → 人话 */
const ISOLATION_REASON_LABELS: Record<string, string> = {
  'non-linux': '本机系统不支持',
  'cgroup-v1': '本机使用旧版资源隔离',
  'not-delegated': '系统未授权资源隔离',
  'controllers-unavailable': '资源隔离组件不可用',
  'dev-explicit-disable': '已手动关闭',
}

/** 资源隔离行：cgroup 显示已启用，noop 显示原因。 */
export function isolationLabel(isolation: IsolationStatus, fallbackReason: string | null): string {
  if (isolation === 'cgroup') return 'cgroup（已启用）'
  const reason = fallbackReason
    ? (ISOLATION_REASON_LABELS[fallbackReason] ?? fallbackReason)
    : '未启用'
  return `noop（${reason}）`
}

export function filesystemView(health: BtrfsHealth): FilesystemView {
  if (health.status === 'not_btrfs') {
    return {
      filesystem: filesystemTypeLabel(health.filesystemType),
      metadata: null,
      metadataLevel: null,
    }
  }
  if (health.status === 'unavailable') {
    return { filesystem: `不可读取 · ${health.error}`, metadata: null, metadataLevel: null }
  }
  const runway = health.metadataRunway
  const status = health.status === 'ok' ? '正常' : health.status === 'warning' ? '偏低' : '不足'
  return {
    filesystem: 'Btrfs',
    metadata: `${status} · ${runway.chunks.toFixed(1)} 块 · 当前 ${runway.currentChunks.toFixed(1)} + 可扩 ${runway.expandableChunks}`,
    metadataLevel: health.status,
  }
}

export interface TaskCleanupView {
  /** 主行文案 */
  value: string
  /** 异常时的第二行直接原因；正常为 null */
  reason: string | null
  /** 是否需要提示（决定颜色） */
  warning: boolean
}

/**
 * 任务目录清理行：首扫前显示等待首次扫描；正常显示上次扫描时间，异常显示待清理数与
 * 滞留时长，并在第二行给出直接原因。清理是否有效由 status/pending 表达；没有到期任务时
 * "几天没清理"是正常的，且 root 回收由 host 负责、不会更新 daemon 的 lastSuccessAt，
 * 所以正常态展示"上次扫描"而不是"上次清理"。
 */
export function taskCleanupView(cleanup: TaskCleanup, now = Date.now()): TaskCleanupView {
  // lastRunAt 为 null = 一轮扫描都还没跑过（daemon 启动后首扫延迟内），不是异常。
  if (cleanup.lastRunAt === null) {
    return { value: '等待首次扫描', reason: null, warning: false }
  }
  if (cleanup.status === 'unavailable') {
    return {
      value: `状态不可用 · ${cleanup.reasonMessage ?? '原因未知'}`,
      reason: null,
      warning: true,
    }
  }
  if (cleanup.status === 'blocked') {
    const age =
      cleanup.oldestPendingAgeMs !== null
        ? ` · 已滞留 ${formatDuration(cleanup.oldestPendingAgeMs)}`
        : ''
    return {
      value: `${cleanup.pendingCount} 个待清理${age}`,
      reason: cleanup.reasonMessage,
      warning: true,
    }
  }
  return {
    value: `正常 · 上次扫描 ${formatAgo(now - cleanup.lastRunAt)}`,
    reason: null,
    warning: false,
  }
}

// ── 健康分档 ─────────────────────────────────────────────────────────

export type HealthLevel = 'ok' | 'busy' | 'critical'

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
  | 'host-memory-tight'
  | 'host-memory-high'

export interface HealthStatus {
  level: HealthLevel
  text: string
  /** 本次判定命中的问题键；正常运行时为空数组 */
  issueKeys: HealthIssueKey[]
}

const CPU_PACKAGE_LABEL = /^package id \d+$/i
const CPU_DIE_LABEL = /^(tctl|tdie|tccd\d*)$/i

/**
 * 取某类别的代表传感器：CPU 取整包（Package id / Tctl 等），其余类别取最高读数。
 *
 * deriveHealth 的 CPU 判定与温度行共用它，保证首页 CPU 高温告警与温度行同源。
 */
export function representativeThermalSensor(
  sensors: ThermalSensor[],
  category: ThermalCategory,
): ThermalSensor | null {
  const group = sensors.filter((sensor) => sensor.category === category)
  if (group.length === 0) return null

  if (category === 'cpu') {
    const candidates = [
      group.find((sensor) => CPU_PACKAGE_LABEL.test(sensor.label)),
      group.find((sensor) => CPU_DIE_LABEL.test(sensor.label)),
      group.find((sensor) => sensor.driver.toLowerCase() === 'x86_pkg_temp'),
    ]
    const preferred = candidates.find(
      (sensor): sensor is ThermalSensor =>
        sensor !== undefined && sensor.inputMillicelsius !== null,
    )
    if (preferred) return preferred
  }

  const readable = group.filter(
    (sensor): sensor is ThermalSensor & { inputMillicelsius: number } =>
      sensor.inputMillicelsius !== null,
  )
  if (readable.length === 0) return group[0] ?? null
  return readable.reduce((hottest, sensor) =>
    sensor.inputMillicelsius > hottest.inputMillicelsius ? sensor : hottest,
  )
}

/** PSI 非正常档位是否构成压力问题；unavailable（平台不支持/读取失败/未采样）不算 */
function psiIssueLevel(level: PsiLevel): boolean {
  return level === 'warning' || level === 'critical'
}

/** CPU 是否接近配额（>80%），用于"资源紧张"判定 */
function nearCpuLimit(s: DaemonResourceSession): boolean {
  return s.isolation === 'cgroup' && s.cpu.quotaCores > 0 && s.cpu.cores / s.cpu.quotaCores > 0.8
}

/**
 * 从资源快照派生整体健康状态（顶部横幅用）。
 *
 * 优先级：熔断/高压 > 紧张 > 正常。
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
      text: `BTRFS 元数据安全余量不足（${r.btrfs.health.metadataRunway.chunks.toFixed(1)} 块）`,
      issueKeys: ['btrfs-metadata'],
    }
  }
  const interrupted = r.sessions.filter((s) => s.breaker.state === 'interrupted').length
  const memCritical = r.guard.psi.memory === 'critical'
  const ioCritical = r.guard.psi.io === 'critical'
  const memUsed = r.systemMemory?.usedPercent ?? null
  const memHigh = memUsed !== null && memUsed >= MEMORY_USED_CRITICAL_PERCENT
  const memTight = memUsed !== null && memUsed >= MEMORY_USED_WARNING_PERCENT
  if (interrupted > 0 || memCritical || ioCritical || memHigh) {
    const parts: string[] = []
    const issueKeys: HealthIssueKey[] = []
    if (interrupted > 0) {
      parts.push(`${interrupted} 个对话正被系统压制`)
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
    if (memHigh) {
      parts.push('内存占用过高（' + Math.round(memUsed ?? 0) + '%）')
      issueKeys.push('host-memory-high')
    }
    return { level: 'critical', text: parts.join(' · '), issueKeys }
  }

  const cpu = representativeThermalSensor(r.thermal.sensors, 'cpu')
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
      text: `BTRFS 元数据安全余量偏低（${r.btrfs.health.metadataRunway.chunks.toFixed(1)} 块）`,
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

  if (
    psiIssueLevel(r.guard.psi.memory) ||
    psiIssueLevel(r.guard.psi.io) ||
    r.sessions.some(nearCpuLimit) ||
    memTight
  ) {
    const issueKeys: HealthIssueKey[] = []
    if (psiIssueLevel(r.guard.psi.memory)) issueKeys.push('memory-pressure')
    if (psiIssueLevel(r.guard.psi.io)) issueKeys.push('io-pressure')
    if (r.sessions.some(nearCpuLimit)) issueKeys.push('near-cpu-limit')
    if (memTight) issueKeys.push('host-memory-tight')
    return { level: 'busy', text: '资源紧张', issueKeys }
  }

  return {
    level: 'ok',
    text:
      r.isolation === 'noop'
        ? `运行正常 · 未启用资源隔离 · ${r.activeSessionCount} 个对话`
        : `运行正常 · 隔离生效 · ${r.activeSessionCount} 个对话`,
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
