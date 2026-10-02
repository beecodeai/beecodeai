/**
 * daemon 版本态判断：已安装且与最新版本不同才算「可升级」；从未安装不算升级。
 * 列表徽标与详情升级入口共用同一判据。
 */
export function canUpgrade(installedBuildId: string | null, latestBuildId: string | null): boolean {
  return installedBuildId !== null && latestBuildId !== null && installedBuildId !== latestBuildId
}
