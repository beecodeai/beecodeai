/**
 * env-config — daemon 可调参数的环境变量读取
 *
 * 提供环境统一管理：DEFAULT_ENV（安全默认值）。
 * 所有路径、服务名、DB 名均从 getEnvSuffix() 派生。
 *
 * 资源/CPU/卡死阈值不是环境变量，已固化为常量（见 resources/limits.ts）。
 */

import { homedir } from 'node:os'
import { join, normalize, resolve, sep } from 'node:path'
import { resolveSelfInvocation } from './services/self-invocation'

// ─── 环境 & 部署配置 ──────────────────────────────────────────────

/** getEnv() 的 fallback，永远 dev（安全默认，永不变） */
const DEFAULT_ENV = 'dev'

/** 部署数据根目录段：`.beecodeai` 或 `.beecodeai-<代号>`。 */
const DEPLOYMENT_SEGMENT = /^\.beecodeai($|-)/
/** Agent 工作区段：出现在部署根之后时，该路径属于工作区子目录。 */
const WORKDIRS_SEGMENT = 'workdirs'

/**
 * 检查路径是否为部署数据路径（`~/.beecodeai*` 或任意位置的 `.beecodeai*` 根）。
 *
 * 判定按**最终路径**（先 `resolve`，相对路径按进程 cwd 展开）的路径段进行：
 * - 找最后一个 `.beecodeai` / `.beecodeai-<代号>` 段；
 * - 该段之后出现 `workdirs` → 是 Agent 工作区子路径，放行；
 * - 否则视为部署数据路径。
 *
 * 为什么不能整串 `includes('/workdirs/')`：HOME 上层本身含 `workdirs` 时
 * （如任务工作区下的临时 HOME），真正的部署根会被误判成安全目录。
 *
 * 注意：`/tmp/foo/.beecodeai-prod` 这类「名字像部署根」的路径也会被拦，
 * 这是有意的保守边界；开发请用不带该名字的临时目录。
 */
export function isProductionPath(p: string): boolean {
  const segments = resolve(p).split(sep)
  let lastDeploymentIndex = -1
  for (let index = 0; index < segments.length; index += 1) {
    if (DEPLOYMENT_SEGMENT.test(segments[index])) lastDeploymentIndex = index
  }
  if (lastDeploymentIndex < 0) return false
  return !segments.slice(lastDeploymentIndex + 1).includes(WORKDIRS_SEGMENT)
}

/**
 * 开发构建判定：没有编译期 buildId，或不是编译产物（`bun src/...` / 普通 dist）。
 *
 * 两个信号都要：只看 buildId 会漏掉「源码运行但环境里带了 buildId」的绕过；
 * 只看编译产物会把未注入 buildId 的发布包当成开发包。正式构建两者同时成立。
 */
export function isDevelopmentBuild(input: {
  buildId: string | undefined
  compiled: boolean
}): boolean {
  return input.buildId === undefined || input.buildId === '' || !input.compiled
}

/** 开发构建写入部署数据路径时的统一提示；`dbPath` 由数据根派生，不再单独配置。 */
export function daemonWriteGuardMessage(target: string): string {
  return [
    `[daemon] 拒绝启动: 开发构建不能写入部署数据目录 ${target}`,
    '生产/验收/安卓正常由安装器、daemon 或宿主设置数据根，不需要手动设 DIR。',
    '开发请清掉继承的环境变量：',
    '  env -u BEECODEAI_ENV -u BEECODEAI_DIR bun run dev',
    '或指向普通临时目录（目录名不要含 .beecodeai-*）：',
    '  BEECODEAI_ENV=dev BEECODEAI_DIR=<临时目录> bun run dev',
    '',
    'Windows PowerShell：',
    '  Remove-Item Env:BEECODEAI_ENV,Env:BEECODEAI_DIR -ErrorAction SilentlyContinue',
    '  $env:BEECODEAI_ENV="dev"; $env:BEECODEAI_DIR="$env:TEMP\\beecodeai-dev"; bun run dev',
  ].join('\n')
}

/**
 * 启动写入守卫：在打开数据库、读写配置、发布端口之前调用。
 *
 * 只检查最终要写的目录（数据根与由它派生的 DB 路径）；开发构建命中部署路径即拒绝。
 * 正式构建（编译产物 + buildId）无论路径如何都放行——生产服务本来就写在部署根。
 */
export function assertSafeDaemonWriteTargets(input: {
  dataDir: string
  dbPath: string
  buildId: string | undefined
  compiled: boolean
}): void {
  if (!isDevelopmentBuild(input)) return
  const target = [input.dataDir, input.dbPath].find((candidate) => isProductionPath(candidate))
  if (target === undefined) return
  throw new Error(daemonWriteGuardMessage(target))
}

// ─── 运行时参数 ────────────────────────────────────────────────────

const DEFAULT_IDLE_TIMEOUT_MS = 60 * 60_000

/** 读取整数环境变量；非整数或 < min 时回退 fallback */
function readInt(name: string, fallback: number, min: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isInteger(n) || n < min) {
    console.warn(`[env-config] invalid ${name}="${raw}", using default ${fallback}`)
    return fallback
  }
  return n
}

// ─── 环境函数 ──────────────────────────────────────────────────────

/** 运行时环境（默认 dev，Secure by Default） */
export function getEnv(): string {
  return (process.env.BEECODEAI_ENV || DEFAULT_ENV).toLowerCase()
}

/** 是否为开发环境 */
export function isDevEnv(): boolean {
  return getEnv() === 'dev'
}

/** 根据 env 值计算后缀：一律 '-{env}'。 */
export function getEnvSuffixFor(env: string): string {
  return `-${env}`
}

/** 运行时环境后缀 */
export function getEnvSuffix(): string {
  return getEnvSuffixFor(getEnv())
}

/** 获取 beecodeai 数据目录路径：支持 BEECODEAI_DIR 环境变量覆盖 */
export function getBeecodeaiDir(): string {
  // 支持环境变量覆盖（用于验收测试等场景）
  const envDir = process.env.BEECODEAI_DIR
  if (envDir) return envDir
  if (isDevEnv()) return join(import.meta.dirname, '../../data')
  return join(homedir(), `.beecodeai${getEnvSuffix()}`)
}

// ─── 本机部署（deployment）访问器 ─────────────────────────────────
//
// 一个物理主机可以并存多个「部署」：不同代（v6/v7）或同代不同用途。
// 部署代号是运维/安装层的身份，落到数据根/服务名/端口/二进制路径。
// 运行时数据根仍由 BEECODEAI_ENV 决定；CLI 服务命令的「当前部署」优先
// 从二进制自身路径解析（见 getDeployment）。

/** 保留代号：dev 是本地运行时身份（数据根在仓库 data/），不能安装成服务。 */
export const RESERVED_DEPLOYMENTS = new Set(['dev'])

const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/

/** 校验安装时显式给出的部署代号。 */
export function validateDeploymentCode(code: string): string {
  if (!DEPLOYMENT_CODE_PATTERN.test(code)) {
    throw new Error(`invalid deployment code "${code}" (expected ${DEPLOYMENT_CODE_PATTERN})`)
  }
  if (RESERVED_DEPLOYMENTS.has(code)) {
    throw new Error(`reserved deployment code "${code}"`)
  }
  return code
}

/** 部署根目录：~/.beecodeai-<deployment>。 */
export function getDeploymentDir(deployment: string, home: string = homedir()): string {
  return join(home, `.beecodeai${getEnvSuffixFor(deployment)}`)
}

/** 部署二进制路径：<deploymentDir>/bin/beecodeai。 */
export function getDeploymentExecutable(deployment: string, home: string = homedir()): string {
  return join(getDeploymentDir(deployment, home), 'bin', 'beecodeai')
}

/**
 * 从二进制绝对路径后缀解析部署代号：`/.beecodeai-<code>/bin/beecodeai`。
 *
 * 只匹配路径后缀，不要求当前 `homedir()`（sudo/跨用户调用也能命中），
 * `<code>` 必须通过部署代号正则；不匹配时返回 undefined
 * （legacy `/usr/local/bin/beecodeai`、开发态等）。
 */
export function deploymentFromExecutable(
  executablePath: string = process.execPath,
): string | undefined {
  const resolved = normalize(executablePath)
  const match = /\/\.beecodeai-([a-z0-9][a-z0-9-]{0,30})\/bin\/beecodeai$/.exec(resolved)
  return match?.[1]
}

/**
 * CLI 服务命令的「当前部署」：从二进制自身路径解析（复用
 * `resolveSelfInvocation().executable`）；解析不到明确报错，不再回落编译期常量。
 */
export function getDeployment(executablePath: string = resolveSelfInvocation().executable): string {
  const fromPath = deploymentFromExecutable(executablePath)
  if (fromPath) return fromPath
  throw new Error(
    `无法从当前可执行文件识别部署：${executablePath}；请使用本部署二进制 ~/.beecodeai-<代号>/bin/beecodeai`,
  )
}

/** Linux systemd 服务名：beecodeai-daemon[-<deployment>]。 */
export function linuxServiceName(deployment: string): string {
  return `beecodeai-daemon${getEnvSuffixFor(deployment)}`
}

/** macOS LaunchDaemon label：com.beecodeai.daemon.<deployment>。 */
export function macosServiceLabel(deployment: string): string {
  return `com.beecodeai.daemon.${deployment}`
}

/**
 * Daemon 监听端口：显式 BEECODEAI_PORT > PORT > 0（由 OS 在 bind 时分配随机可用端口）。
 *
 * 不再有按部署/按 env/平台的编译期默认端口；端口是运行期事实，不是配置。
 */
export function resolveListenerPort(): number {
  const explicit = process.env.BEECODEAI_PORT
  if (explicit !== undefined && explicit !== '') return parsePortValue('BEECODEAI_PORT', explicit)
  const fromPort = process.env.PORT
  if (fromPort !== undefined && fromPort !== '') return parsePortValue('PORT', fromPort)
  return 0
}

function parsePortValue(name: string, raw: string): number {
  const parsed = Number(raw)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`[env-config] invalid ${name}="${raw}"`)
  }
  return parsed
}

// ─── 会话参数 ──────────────────────────────────────────────────────

/** idle 自动关闭超时（ms）；默认 1h，可为 0（禁用 idle TTL） */
export function getIdleTimeoutMs(): number {
  return readInt('BEECODEAI_IDLE_TIMEOUT_MS', DEFAULT_IDLE_TIMEOUT_MS, 0)
}

// ─── 磁盘容量保护 ─────────────────────────────────────────────────

const DEFAULT_DISK_WARNING_PERCENT = 85
const DEFAULT_DISK_BLOCK_PERCENT = 95

/** Task 存储磁盘使用率阈值。无效或顺序错误时回退安全默认值。 */
export function getDiskCapacityThresholds(): {
  warningPercent: number
  blockPercent: number
} {
  const warningPercent = readInt('BEECODEAI_DISK_WARNING_PERCENT', DEFAULT_DISK_WARNING_PERCENT, 0)
  const blockPercent = readInt('BEECODEAI_DISK_BLOCK_PERCENT', DEFAULT_DISK_BLOCK_PERCENT, 1)
  if (warningPercent >= blockPercent || blockPercent > 100) {
    console.warn(
      `[env-config] invalid disk thresholds warning=${warningPercent}, block=${blockPercent}; using defaults`,
    )
    return {
      warningPercent: DEFAULT_DISK_WARNING_PERCENT,
      blockPercent: DEFAULT_DISK_BLOCK_PERCENT,
    }
  }
  return { warningPercent, blockPercent }
}
