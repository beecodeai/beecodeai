/**
 * daemon install 子命令 — 提权重入、三平台安装分支、读取现有配置、合并桌面端安装结果。
 *
 * 来源：原 commands/daemon.ts 行 630–658（桌面端配置读取与结果合并）、853–1126（install 注册链）；纯搬移，未改行为。
 * 配合：daemon-platform-*.ts（平台接线）、daemon-install-artifacts.ts（落盘工具）、daemon-install.ts（安装流程）。
 */
import { execFileSync, spawnSync } from 'node:child_process'
import { chownSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { Command } from 'commander'
import {
  parseDaemonInstallConfig,
  writeComputerConfigAtomic as writeCanonicalComputerConfig,
} from '../../../install-support/config-contract.mjs'
import { buildId } from '../../build-id'
import { readOptionalComputerConfig } from '../../computer/config'
import {
  getDeploymentDir,
  getDeploymentExecutable,
  macosServiceLabel,
  validateDeploymentCode,
} from '../../env-config'
import { resolveSelfInvocation } from '../../services/self-invocation'
import {
  assertServiceInstallInvocation,
  installDaemon,
  resolveDesktopExecutableEscalationArgv,
  resolveInstallEscalation,
} from '../daemon-install'
import {
  installConfigPath,
  placeDeploymentBinary,
  resolveDesktopExecutable,
  restoreRegularFile,
  snapshotRegularFile,
  writeRootFileAtomic,
} from '../daemon-install-artifacts'
import { linuxDaemonService, linuxDesktopService } from '../daemon-platform-linux'
import {
  macOSDesktopService,
  macOSInstallService,
  readMacOSInstallOwner,
} from '../daemon-platform-macos'
import { windowsDaemonService, windowsDeployment } from '../daemon-platform-windows'
import { resolveLinuxInstallTarget } from '../daemon-service-linux'
import {
  assertNoLegacyMacOSInstallation,
  macosInstallOwnerPath,
  macosLogsDir,
  readMacOSAccount,
  resolveMacOSInstallTarget,
} from '../daemon-service-macos'
import {
  type CliCommandServices,
  invalidParams,
  operationFailed,
  parseDeploymentPort,
} from '../runtime-services'

/**
 * 安装桌面端前读取已落盘的 Daemon 配置。
 *
 * 全新无配置安装（尚未 enrollment）没有连接事实，跳过桌面端安装；
 * 配置存在但无效则明确失败，不静默跳过桌面端。
 */
async function readInstallConfigIfPresent(configPath: string): Promise<{
  computerId: number
  serverUrl: string
  computerToken: string
} | null> {
  const current = await readOptionalComputerConfig(configPath)
  if (!current.exists) return null
  if (!current.valid) {
    throw operationFailed(`无法安装桌面端：现有接入器配置无效（${current.issues.join('; ')}）`)
  }
  return current.config
}

/** 把桌面端安装结果并入 daemon install 输出；无配置或非 Linux/macOS 平台没有安装步骤。 */
async function attachDesktopInstallResult(
  result: unknown,
  installDesktop: (() => Promise<unknown | undefined>) | undefined,
): Promise<unknown> {
  if (!installDesktop) return result
  const desktop = await installDesktop()
  if (desktop === undefined) return result
  return { ...(result as Record<string, unknown>), desktop }
}

export function registerDaemonInstallCommand(daemon: Command, services: CliCommandServices): void {
  const { output, runtime } = services
  const fetchImpl = (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input, init)

  daemon
    .command('install')
    .description('安装接入器；安装与运行分离，--no-start 只安装不启动')
    .option('--config <config>', '接入器安装配置')
    .option(
      '--deployment <code>',
      '本机部署代号（安装时必填；Windows Desktop 由 BEECODEAI_ENV 提供）',
    )
    .option('--port <port>', '显式监听端口（缺省由 OS 随机分配）')
    .option(
      '--desktop-executable <path>',
      '桌面端二进制来源（Linux/macOS 生效；缺省按 BEECODEAI_DESKTOP_BINARY/相邻 beecodeai-desktop/已装 libexec 解析）',
    )
    .option('--no-start', '只安装（落文件/写配置/注册任务），不启动服务')
    .action(
      async (options: {
        config?: string
        deployment?: string
        port?: string
        start?: boolean
        desktopExecutable?: string
      }) => {
        const self = resolveSelfInvocation()
        const requestedDeployment =
          options.deployment?.trim().toLowerCase() ??
          (runtime.platform === 'win32' ? windowsDeployment(runtime.env) : undefined)
        if (!requestedDeployment) {
          throw invalidParams(
            '缺少 --deployment <代号>；例：beecodeai daemon install --deployment <代号>',
          )
        }
        const deployment = validateDeploymentCode(requestedDeployment)
        const port = parseDeploymentPort(options.port)
        const noStart = options.start === false
        // 非 root 时 CLI 自行提权重入：bootstrap 只负责下载并执行发布二进制。
        // sudo/su 会设置 SUDO_USER，安装用户仍由 resolveLinuxInstallTarget/resolveMacOSInstallTarget 解析。
        if (runtime.platform === 'linux' || runtime.platform === 'darwin') {
          assertServiceInstallInvocation(runtime.platform, self.argsPrefix)
          // B4：sudo/su 默认重置环境，提权前把 BEECODEAI_DESKTOP_BINARY 固化成显式参数，
          // 避免重入后来源被静默换成 adjacent/libexec（Linux/macOS host 来源都用它）。
          const escalationExtraArgv = resolveDesktopExecutableEscalationArgv({
            desktopExecutableOption: options.desktopExecutable,
            desktopExecutableEnv: runtime.env.BEECODEAI_DESKTOP_BINARY,
          })
          const escalation = resolveInstallEscalation({
            platform: runtime.platform,
            uid: runtime.uid,
            executable: self.executable,
            argsPrefix: self.argsPrefix,
            argv: runtime.argv,
            extraArgv: escalationExtraArgv,
          })
          if (escalation) {
            const sudoResult = spawnSync(escalation.sudo.command, escalation.sudo.args, {
              stdio: 'inherit',
            })
            if (sudoResult.error) {
              if ((sudoResult.error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw sudoResult.error
              const suResult = spawnSync(escalation.su.command, escalation.su.args, {
                stdio: 'inherit',
              })
              if (suResult.error) throw suResult.error
              process.exit(suResult.status ?? 1)
            }
            process.exit(sudoResult.status ?? 1)
          }
        }
        let service: {
          install(options?: {
            start?: boolean
            waitForHealth?: boolean
            enable?: boolean
          }): Promise<unknown>
        }
        let configPath: string
        let writeConfig: (config: {
          computerId: number
          serverUrl: string
          computerToken: string
        }) => Promise<void>
        let rollbackConfig: (() => Promise<void>) | undefined
        let installBinary: () => void
        let installDesktop:
          | ((options: { start: boolean }) => Promise<unknown | undefined>)
          | undefined
        if (runtime.platform === 'linux') {
          const target = resolveLinuxInstallTarget(
            runtime.env,
            (user) => execFileSync('getent', ['passwd', user], { encoding: 'utf8' }),
            (gid) => execFileSync('getent', ['group', String(gid)], { encoding: 'utf8' }),
          )
          const deploymentDir = getDeploymentDir(deployment, target.home)
          const binaryPath = getDeploymentExecutable(deployment, target.home)
          service = linuxDaemonService(binaryPath, target, deployment, port)
          configPath = installConfigPath(target.home, runtime.env, deployment)
          writeConfig = (config) =>
            writeCanonicalComputerConfig(configPath, config, {
              uid: target.uid,
              gid: target.gid,
              dataRoot: deploymentDir,
            })
          installBinary = () =>
            placeDeploymentBinary(self.executable, binaryPath, target.uid, target.gid)
          installDesktop = async ({ start }) => {
            const config = await readInstallConfigIfPresent(configPath)
            if (!config) return undefined
            const desktopExecutable = resolveDesktopExecutable({
              explicit: options.desktopExecutable,
              envValue: runtime.env.BEECODEAI_DESKTOP_BINARY,
              selfExecutable: self.executable,
              deployment,
              buildId: buildId ?? null,
            })
            return linuxDesktopService(deployment).install(
              {
                dataRoot: deploymentDir,
                sourceExecutable: desktopExecutable.executable,
                config: { ...config, deployment, dataRoot: deploymentDir },
              },
              { start },
            )
          }
        } else if (runtime.platform === 'darwin') {
          const target = resolveMacOSInstallTarget(
            runtime.env,
            readMacOSAccount,
            readMacOSInstallOwner(deployment),
            deployment,
          )
          // 在任何落盘副作用之前做同部署 scope 的 legacy 检测，避免半迁移状态。
          assertNoLegacyMacOSInstallation({
            deployment,
            home: target.home,
            isUserServiceLoaded: () => {
              try {
                execFileSync(
                  'launchctl',
                  ['print', `gui/${target.uid}/${macosServiceLabel(deployment)}`],
                  { stdio: 'ignore' },
                )
                return true
              } catch {
                return false
              }
            },
          })
          const deploymentDir = getDeploymentDir(deployment, target.home)
          const binaryPath = getDeploymentExecutable(deployment, target.home)
          mkdirSync(deploymentDir, { recursive: true, mode: 0o700 })
          chownSync(deploymentDir, target.uid, target.gid)
          writeRootFileAtomic(
            macosInstallOwnerPath(deployment, target.home),
            `${target.user}\n`,
            0o644,
          )
          const logsDir = macosLogsDir(deployment, target.home)
          mkdirSync(logsDir, { recursive: true, mode: 0o755 })
          chownSync(logsDir, target.uid, target.gid)
          configPath = join(deploymentDir, 'daemon-config.json')
          const configSnapshot = snapshotRegularFile(configPath)
          let configurationRestored = false
          writeConfig = (config) =>
            writeCanonicalComputerConfig(configPath, config, {
              uid: target.uid,
              gid: target.gid,
              dataRoot: deploymentDir,
            })
          rollbackConfig = async () => {
            if (configurationRestored) return
            restoreRegularFile(configPath, configSnapshot)
            configurationRestored = true
          }
          service = macOSInstallService(target, deployment, true, fetchImpl, port)
          installBinary = () =>
            placeDeploymentBinary(self.executable, binaryPath, target.uid, target.gid)
          installDesktop = async ({ start }) => {
            const config = await readInstallConfigIfPresent(configPath)
            if (!config) return undefined
            const desktopExecutable = resolveDesktopExecutable({
              explicit: options.desktopExecutable,
              envValue: runtime.env.BEECODEAI_DESKTOP_BINARY,
              selfExecutable: self.executable,
              deployment,
              buildId: buildId ?? null,
            })
            return macOSDesktopService(deployment, true).install(
              {
                dataRoot: deploymentDir,
                home: target.home,
                sourceExecutable: desktopExecutable.executable,
                config: { ...config, deployment, dataRoot: deploymentDir },
              },
              { start },
            )
          }
        } else {
          const home = homedir()
          service = windowsDaemonService(
            deployment,
            undefined,
            runtime.fetch,
            options.desktopExecutable,
          )
          configPath = installConfigPath(home, runtime.env, deployment)
          const configSnapshot = snapshotRegularFile(configPath)
          let configurationRestored = false
          writeConfig = (config) => writeCanonicalComputerConfig(configPath, config)
          rollbackConfig = async () => {
            if (configurationRestored) return
            restoreRegularFile(configPath, configSnapshot)
            configurationRestored = true
          }
          installBinary = () => undefined
        }
        let result: unknown
        if (options.config !== undefined && noStart) {
          // 安装与运行分离：先注册任务（停止态），再 enrollment + 写配置；整个安装阶段不启动服务。
          // 有配置时：Linux 保持任务启用（Enabled 未启动）；macOS Option A 为 launchctl disable（安装即停用），
          // 下一次登录 / 桌面端 daemon start 会 enable 并拉起。无配置（另一分支）保持禁用。
          installBinary()
          result = await service.install({ start: false, enable: true })
          const config = parseDaemonInstallConfig(options.config)
          await installDaemon(config, {
            fetch: fetchImpl,
            writeConfig,
            rollbackConfig,
            installService: async () => {
              // 配置落盘后才装 host（此前在 writeConfig 前被跳过）；host 跟随 --no-start 保持停止。
              if (runtime.platform !== 'linux' && runtime.platform !== 'darwin') return
              result = await attachDesktopInstallResult(
                result,
                installDesktop ? () => installDesktop({ start: false }) : undefined,
              )
            },
          })
        } else if (options.config !== undefined) {
          const config = parseDaemonInstallConfig(options.config)
          await installDaemon(config, {
            fetch: fetchImpl,
            writeConfig,
            rollbackConfig,
            installService: async () => {
              installBinary()
              result = await service.install()
              result = await attachDesktopInstallResult(
                result,
                installDesktop ? () => installDesktop({ start: true }) : undefined,
              )
            },
          })
        } else {
          const existing = await readOptionalComputerConfig(configPath)
          if (existing.exists && !existing.valid) {
            throw operationFailed(`现有接入器配置无效：${existing.issues.join('; ')}`)
          }
          installBinary()
          // 无 --config 的安装只负责落盘与注册；--no-start（安装器默认）不启动、不等健康。
          // 已有有效配置时保持任务启用（Enabled 未启动），下一次登录/桌面端 daemon start 会拉起。
          result = await service.install({
            start: noStart ? false : existing.exists,
            waitForHealth: false,
            enable: existing.exists,
          })
          result = await attachDesktopInstallResult(
            result,
            installDesktop
              ? () => installDesktop({ start: noStart ? false : existing.exists })
              : undefined,
          )
        }
        output(result ?? { ok: true })
      },
    )
}
