/**
 * 电脑在线状态唯一判据
 *
 * 三态：uninstalled / online / offline。
 * - 是否安装以「是否曾见过」为准：`reachability === 'unknown'`（`lastSeenAt` 为 null）
 *   表示从未建立过连接，即从未安装。`installedBuildId` 可能为空（开发构建、未上报
 *   构建号），**不能**作为「未安装」的判据——本机验收已证明在线电脑的该字段可以为 null。
 * - 在线以 `computer/status.online` 优先（与中心 reachability 是同一隧道事实的实时投影）；
 *   status 未加载时用中心实体 reachability。
 * - App↔Server 的连接状态不参与（旧实现用 connectionStatus 兜底，导致「未安装」被判「在线」）。
 *
 * 详情页状态 chip、列表页状态 pill、安装面板等待上线共用本判据。
 */
import type { Computer, ComputerStatus } from '@/lib/schemas/computers-api'

export type ComputerPresence = 'uninstalled' | 'online' | 'offline'

export function computerPresence(
  computer: Pick<Computer, 'reachability'>,
  status: Pick<ComputerStatus, 'online'> | null,
): ComputerPresence {
  if (status) {
    if (status.online === true) return 'online'
    // status 说不在线：从未见过才是「未安装」，见过则为「离线」
    return computer.reachability === 'unknown' ? 'uninstalled' : 'offline'
  }
  return computer.reachability === 'unknown' ? 'uninstalled' : computer.reachability
}

const PRESENCE_LABELS: Record<ComputerPresence, string> = {
  uninstalled: '未安装',
  online: '在线',
  offline: '离线',
}

export function computerPresenceLabel(presence: ComputerPresence): string {
  return PRESENCE_LABELS[presence]
}
