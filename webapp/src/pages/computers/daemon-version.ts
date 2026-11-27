import { compareBuildIds } from '@/lib/build-id'

/**
 * daemon 版本态判断：已安装且与最新版本不同才算「可升级」；从未安装不算升级。
 * 列表徽标与详情升级入口共用同一判据；平台差异由 canUpgradeOnPlatform 收口。
 */
export function canUpgrade(installedBuildId: string | null, latestBuildId: string | null): boolean {
  return installedBuildId !== null && latestBuildId !== null && installedBuildId !== latestBuildId
}

/**
 * 这个平台能否用服务端下发的接入器安装包升级。
 * Android 的接入器随 APK 升级，没有独立制品；升级入口只在桌面平台出现。
 */
export function canUpgradeOnPlatform(
  platform: string | null,
  installedBuildId: string | null,
  latestBuildId: string | null,
): boolean {
  return platform !== 'android' && canUpgrade(installedBuildId, latestBuildId)
}

/**
 * Android 实时运行版本落后服务器时，给「随 App 升级」说明。
 * 不能用 installedBuildId：Android 不调 daemon/desktop/sync，这个字段可能是桌面的旧值。
 */
export function shouldShowAppUpgradeNote(
  platform: string | null,
  runningBuildId: string | null | undefined,
  latestBuildId: string | null,
): boolean {
  if (platform !== 'android' || !runningBuildId || !latestBuildId) return false
  return compareBuildIds(runningBuildId, latestBuildId) === 'older'
}
