import { DEPENDENCY_LABELS } from '@/lib/dependency-labels'
import type { RuntimeInfo, SystemDependencyInfo } from '@/lib/schemas/computer-capabilities'

/** 安装阶段的短文案；不含时长（时长只在会轮询的 RuntimeSection 拼接）。 */
export function installPhaseText(phase: RuntimeInfo['installPhase']): string {
  switch (phase) {
    case 'queued':
      return '排队中'
    case 'preparing':
      return '正在准备运行环境'
    case 'verifying':
      return '正在确认安装结果'
    default:
      return '正在安装'
  }
}

/** 将 Daemon 的 Runtime 状态转换为面向用户的短文案。 */
export function runtimeAvailabilityText(info: RuntimeInfo): string {
  if (info.execution === 'embedded') return '随接入器提供'
  // 平台确实不支持：只有 daemon 明确说 supported=false 才算。
  if (info.supported === false) return '此平台暂不支持'
  // 老 daemon 不带 supported：保持原来的推断（不可安装 + 不可用 = 平台不支持）。
  if (info.supported === undefined && !info.installable && info.availability !== 'available') {
    return '此平台暂不支持'
  }
  if (info.installing) return `${installPhaseText(info.installPhase)}…`
  if (info.error) return info.error
  if (info.blockedByDependency === 'git-for-windows') return '需要 Git for Windows'
  if (info.availability === 'available') {
    if (info.installable && info.updateAvailable && info.latestVersion) {
      const current = info.version ? `当前 v${info.version}` : '当前版本未知'
      return `${current} · 可升级到 v${info.latestVersion}`
    }
    return info.version ? `v${info.version}` : '可用'
  }
  const reason = info.unavailableReason ?? ''
  if (reason.includes('未安装')) return '未安装'
  if (reason.includes('需要 2.0.0 或更高版本')) return '需要升级'
  if (reason.includes('未包含')) return '此版本未包含'
  return '暂不可用'
}

export function dependencyAvailabilityText(info: SystemDependencyInfo): string {
  if (info.status === 'error') return info.error ?? '安装失败'
  if (info.status === 'installing') return `${installPhaseText(info.installPhase)}…`
  if (info.status === 'missing') {
    if (!info.installable) return '当前系统暂不支持自动安装，请手动安装 Git for Windows'
    return `未安装 · ${DEPENDENCY_LABELS[info.id].description}`
  }
  if (info.updateAvailable && info.latestVersion) {
    const current = info.version ? `当前 v${info.version}` : '当前版本未知'
    return `${current} ·\n可升级到 v${info.latestVersion}`
  }
  return info.version ? `v${info.version}` : '可用'
}

export function dependencyInstallButtonText(info: SystemDependencyInfo): string {
  if (info.status === 'installing') return info.installPhase === 'queued' ? '排队中' : '安装中'
  if (info.status === 'error') return '重试'
  if (info.status === 'ready') return info.updateAvailable ? '升级' : '重装'
  return '安装'
}

export function isRuntimeSelectable(info: RuntimeInfo): boolean {
  return info.availability === 'available' && !info.installing && !info.blockedByDependency
}
