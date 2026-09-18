export interface DaemonInstallCommand {
  posix: string
  windows: string
}

/**
 * daemon 安装命令由 Server 单点拼装：buildId 或 deployment 任一缺失时返回 null，
 * 前端不做拼接、也不猜测缺省代号。
 *
 * install.ps1 的 deployment 参数化归 Windows 任务，windows 命令暂不带 -Deployment。
 */
export function buildDaemonInstallCommand(input: {
  serverUrl: string
  buildId: string | null
  daemonInstallConfig: string
  deployment: string | null
}): DaemonInstallCommand | null {
  const { buildId, daemonInstallConfig, deployment } = input
  if (!buildId || !deployment) return null
  const base = input.serverUrl.replace(/\/+$/, '')
  return {
    posix: `curl -fsSL '${base}/dl/${buildId}/install.sh' -o /tmp/beecodeai-install.sh && bash /tmp/beecodeai-install.sh --server '${base}' --build '${buildId}' --config '${daemonInstallConfig}' --deployment '${deployment}'`,
    windows: `iwr '${base}/dl/${buildId}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1; & $env:TEMP\\beecodeai-install.ps1 -Server '${base}' -Build '${buildId}' -Config '${daemonInstallConfig}'`,
  }
}
