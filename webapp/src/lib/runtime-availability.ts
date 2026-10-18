import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'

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
  if (info.execution === 'embedded') return '随守护进程提供'
  if (!info.installable) return '此平台暂不支持'
  if (info.installing) return `${installPhaseText(info.installPhase)}…`
  if (info.error) return info.error
  if (info.availability === 'available') {
    if (info.updateAvailable && info.latestVersion) {
      const current = info.version ? `当前 v${info.version}` : '当前版本未知'
      return `${current} · 可升级到 v${info.latestVersion}`
    }
    return info.version ? `v${info.version}` : '可用'
  }
  const reason = info.unavailableReason ?? ''
  if (reason.includes('未安装')) return '未安装'
  if (reason.includes('未包含')) return '此版本未包含'
  return '暂不可用'
}

export function isRuntimeSelectable(info: RuntimeInfo): boolean {
  return info.availability === 'available' && !info.installing
}
