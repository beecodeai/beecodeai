import { existsSync, readFileSync } from 'node:fs'
import { homedir, machine } from 'node:os'
import { join } from 'node:path'
import { type ExternalProduct, resolveExternalProduct } from '../external-product'
import { compareSemver, extractSemver } from '../version-utils'
import {
  isDeepSeekHarnessNodeVersionSupported,
  isDeepSeekHarnessVersionSupported,
} from './compatibility'

/** Windows 只有桌面版可选；缺失时用这句可操作文案（运行页/会话共用）。 */
export const DESKTOP_RUNTIME_REQUIRED_MESSAGE =
  'DeepSeek Harness 桌面版未安装或不可用，请在这台电脑的「编程引擎」里安装或修复'

/** 官方 Windows 桌面版只有 x64；ARM64 明确不支持，不能落 npm。 */
export const ARM64_UNSUPPORTED_MESSAGE = '官方 DeepSeek Harness 桌面版暂不支持 Windows ARM64'

export interface DesktopRuntimeOptions {
  platform?: NodeJS.Platform
  arch?: string
  localAppData?: string
  /** macOS: app bundle dirs to probe in order; defaults to /Applications then ~/Applications. */
  applicationDirs?: string[]
}

/**
 * Windows ARM64 检测：daemon 自己可能是 x64 在 ARM64 上模拟，process.arch 不可靠。
 * x64 模拟进程的 PROCESSOR_ARCHITEW6432 是 ARM64；原生 ARM64 进程的 ARCHITECTURE 是 ARM64。
 */
export function isWindowsArm64(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (platform !== 'win32') return false
  const native = (env.PROCESSOR_ARCHITEW6432 ?? env.PROCESSOR_ARCHITECTURE ?? '').toUpperCase()
  if (native === 'ARM64') return true
  try {
    return machine() === 'arm64'
  } catch {
    return false
  }
}

function effectiveWindowsArch(options: DesktopRuntimeOptions): string {
  if (options.arch) return options.arch
  return isWindowsArm64(process.env, options.platform ?? process.platform) ? 'arm64' : process.arch
}

/** 启动 dsh 所需的最小信息；验证脚本和测试可以直接构造。 */
export type DeepSeekHarnessLaunchProduct =
  | { kind: 'npm'; executable: string; nodeExecutable: string }
  | { kind: 'desktop'; executable: string; entry: string; env: Record<string, string> }

export interface NpmDeepSeekHarnessProduct extends ExternalProduct {
  kind: 'npm'
  nodeExecutable: string
}

export interface DesktopDeepSeekHarnessProduct {
  kind: 'desktop'
  executable: string
  entry: string
  version: string
  env: Record<string, string>
}

const MAC_DESKTOP_APP_NAME = 'DeepSeek Harness.app'

/**
 * macOS 官方桌面版：arm64 包已验证；x64 包尚未在 Intel 机器上验证，
 * 首版只复用 arm64，Intel 继续走 npm。
 *
 * asar 内部路径不能 existsSync/stat（Bun 会把 app.asar 当文件），所以只检查
 * app.asar 文件本身，entry 只拼字符串交给 Electron。
 */
function resolveMacDesktopDeepSeekHarness(
  options: DesktopRuntimeOptions,
): DesktopDeepSeekHarnessProduct | undefined {
  const dirs = options.applicationDirs ?? [
    join('/Applications', MAC_DESKTOP_APP_NAME),
    join(homedir(), 'Applications', MAC_DESKTOP_APP_NAME),
  ]
  for (const appDir of dirs) {
    const resources = join(appDir, 'Contents', 'Resources')
    const runtimeJson = join(resources, 'runtime', 'primary-runtime', 'runtime.json')
    const asar = join(resources, 'app.asar')
    const executable = join(appDir, 'Contents', 'MacOS', 'DeepSeek Harness')
    if (!existsSync(runtimeJson) || !existsSync(asar) || !existsSync(executable)) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(runtimeJson, 'utf8'))
    } catch {
      continue
    }
    const runtime = parsed as { desktopVersion?: unknown; platform?: unknown; arch?: unknown }
    if (runtime.platform !== 'darwin' || runtime.arch !== 'arm64') continue
    if (typeof runtime.desktopVersion !== 'string') continue
    if (!isDeepSeekHarnessVersionSupported(runtime.desktopVersion)) continue
    return {
      kind: 'desktop',
      executable,
      entry: join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
      version: runtime.desktopVersion,
      env: { ELECTRON_RUN_AS_NODE: '1' },
    }
  }
  return undefined
}

export type ResolvedDeepSeekHarnessProduct =
  | NpmDeepSeekHarnessProduct
  | DesktopDeepSeekHarnessProduct

interface NpmDeepSeekHarnessResolution {
  product?: NpmDeepSeekHarnessProduct
  error?: Error
}

/** 两个可用运行时取较新；相同版本优先桌面版，避免多跑一份 npm。 */
export function selectDeepSeekHarnessProduct(
  desktop: DesktopDeepSeekHarnessProduct | undefined,
  npm: NpmDeepSeekHarnessProduct | undefined,
): ResolvedDeepSeekHarnessProduct | undefined {
  if (desktop && npm) {
    return compareSemver(desktop.version, npm.version) >= 0 ? desktop : npm
  }
  return desktop ?? npm
}

/**
 * Resolve the npm-installed dsh and its Node. Keep the error separate: macOS
 * can fall back to an installed desktop app when npm is missing, old, or broken.
 */
async function resolveNpmDeepSeekHarnessProduct(
  resolveProduct: typeof resolveExternalProduct,
): Promise<NpmDeepSeekHarnessResolution> {
  let product: ExternalProduct | undefined
  try {
    product = await resolveProduct('dsh')
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  if (!product) return {}
  if (!isDeepSeekHarnessVersionSupported(product.version)) {
    return {
      error: new Error(
        `DeepSeek Harness 需要 0.2.0 或更高版本，当前版本为 ${product.version}，请先升级 dsh`,
      ),
    }
  }
  let node: ExternalProduct | undefined
  try {
    node = await resolveProduct('node')
  } catch (error) {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }
  if (!node || !isDeepSeekHarnessNodeVersionSupported(node.version)) {
    return {
      error: new Error(
        'DeepSeek Harness 需要 Node.js ^22.19 或 >=24，当前版本为 ' +
          (node?.version ?? '不可用') +
          '，请先升级 Node.js',
      ),
    }
  }
  return { product: { kind: 'npm', ...product, nodeExecutable: node.executable } }
}

/**
 * Resolve the installed DeepSeek Harness executable and (for npm) a compatible Node.
 *
 * Windows 只认官方桌面版：它把 dsh 运行时打进 resources/app.asar，磁盘上只算一个文件，
 * 开机后第一次启动不再逐文件过 Defender（npm 安装是 6 万多个散文件，冷启动 20+ 秒）。
 * 桌面版不可用就明确报错，不回退 npm（负责人 2026-10-29 决定）。
 *
 * macOS 允许桌面版与 npm 并存：会话启动时取较新者（相同版本优先桌面版），
 * 这样桌面版旧了可以升级 npm，npm 旧了也可以用桌面版，不会被迫降级。
 *
 * 最低 dsh 版本为 0.2.0：0.2 起 acp profile 才提供 PTC runtime（ptc-runtime），
 * 且会话事件为 v4。dsh 由产品安装器按 catalog 的默认 spec 独立安装/升级，
 * 因此需要显式版本门；校验放在这里（会话启动与 runtimeInfo 两条路径共用，
 * 是启动链上最早拿到准确版本的位置）。
 */
export async function resolveDeepSeekHarnessProduct(
  options: DesktopRuntimeOptions = {},
  resolveProduct = resolveExternalProduct,
): Promise<ResolvedDeepSeekHarnessProduct | undefined> {
  const platform = options.platform ?? process.platform
  // Windows 只装、只用官方桌面版；没有桌面版就不工作，不回退 npm。
  if (platform === 'win32') {
    // 官方只发 x64 安装包；ARM64 明确不支持，不尝试安装、不落 npm。
    if (effectiveWindowsArch(options) !== 'x64') {
      throw new Error(ARM64_UNSUPPORTED_MESSAGE)
    }
    const desktop = resolveDesktopDeepSeekHarness(options)
    if (!desktop) throw new Error(DESKTOP_RUNTIME_REQUIRED_MESSAGE)
    return desktop
  }
  const desktop = platform === 'darwin' ? resolveDesktopDeepSeekHarness(options) : undefined
  const npm = await resolveNpmDeepSeekHarnessProduct(resolveProduct)
  const selected = selectDeepSeekHarnessProduct(desktop, npm.product)
  if (selected) return selected
  if (npm.error) throw npm.error
  return undefined
}

/**
 * 官方 Windows 桌面版默认装到 per-user 的 LOCALAPPDATA；runtime.json 记录它自带的 dsh 版本。
 *
 * asar 内部路径不能 existsSync/stat（Bun 会报 ENOTDIR），所以只检查 asar 文件本身；
 * entry 交给 Electron 解析。
 */
export function resolveDesktopDeepSeekHarness(
  options: DesktopRuntimeOptions = {},
): DesktopDeepSeekHarnessProduct | undefined {
  const platform = options.platform ?? process.platform
  if (platform === 'darwin') return resolveMacDesktopDeepSeekHarness(options)
  if (platform !== 'win32') return undefined
  if (effectiveWindowsArch(options) !== 'x64') return undefined
  const localAppData = options.localAppData ?? process.env.LOCALAPPDATA
  if (!localAppData) return undefined
  const dir = join(localAppData, 'Programs', 'DeepSeek Harness')
  const runtimeJson = join(dir, 'resources', 'runtime', 'primary-runtime', 'runtime.json')
  const asar = join(dir, 'resources', 'app.asar')
  const executable = join(dir, 'DeepSeek Harness.exe')
  if (!existsSync(runtimeJson) || !existsSync(asar) || !existsSync(executable)) return undefined
  let version: string
  try {
    const parsed: unknown = JSON.parse(readFileSync(runtimeJson, 'utf8'))
    const desktopVersion = (parsed as { desktopVersion?: unknown }).desktopVersion
    if (typeof desktopVersion !== 'string') return undefined
    version = desktopVersion
  } catch {
    return undefined
  }
  if (!isDeepSeekHarnessVersionSupported(version)) return undefined
  return {
    kind: 'desktop',
    executable,
    entry: join(asar, 'dsh', 'node_modules', '@deepseek-ai', 'dsh-desktop-host', 'lib', 'cli.js'),
    version,
    env: { ELECTRON_RUN_AS_NODE: '1' },
  }
}

export async function getDeepSeekHarnessVersion(
  options: DesktopRuntimeOptions = {},
): Promise<string | undefined> {
  // 运行页/启动注册只需要“版本或 undefined”；无桌面版/ARM64 不能把 RPC 打挂。
  if ((options.platform ?? process.platform) === 'win32') {
    return resolveDesktopDeepSeekHarness(options)?.version
  }
  return extractSemver((await resolveDeepSeekHarnessProduct(options))?.version)
}
