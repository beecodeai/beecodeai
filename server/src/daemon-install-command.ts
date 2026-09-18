export interface DaemonInstallCommand {
  posix: string
  windows: string
}

/**
 * daemon 安装命令由 Server 单点拼装：buildId 或 deployment 任一缺失时返回 null，
 * 前端不做拼接、也不猜测缺省代号。
 *
 * 用户命令只保留 `--config`：server 地址由 URL 承担，buildId 固定为最新，deployment
 * 由 Server 在生成引导脚本时烧入。POSIX 用 `-o … && bash …`（`curl | bash` 在下载失败时
 * 会静默 exit 0）；Windows 自动化命令显式绕过默认受限的执行策略并检查下载结果。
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
    posix: `curl -fsSL '${base}/install.sh' -o /tmp/beecodeai.sh && bash /tmp/beecodeai.sh --config '${daemonInstallConfig}'`,
    windows: `iwr '${base}/install.ps1' -OutFile $env:TEMP\\beecodeai-install.ps1 -UseBasicParsing; if ($?) { powershell -NoProfile -ExecutionPolicy Bypass -File $env:TEMP\\beecodeai-install.ps1 -Config '${daemonInstallConfig}' } else { throw '下载安装脚本失败' }`,
  }
}
