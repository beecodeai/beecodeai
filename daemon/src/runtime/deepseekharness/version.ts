import { existsSync, readFileSync } from 'node:fs'
import { machine } from 'node:os'
import { join } from 'node:path'
import { type ExternalProduct, resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'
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

export type ResolvedDeepSeekHarnessProduct =
  | NpmDeepSeekHarnessProduct
  | DesktopDeepSeekHarnessProduct

/**
 * Resolve the installed DeepSeek Harness executable and (for npm) a compatible Node.
 *
 * Windows 只认官方桌面版：它把 dsh 运行时打进 resources/app.asar，磁盘上只算一个文件，
 * 开机后第一次启动不再逐文件过 Defender（npm 安装是 6 万多个散文件，冷启动 20+ 秒）。
 * 桌面版不可用就明确报错，不回退 npm（负责人 2026-10-29 决定）。
 *
 * 最低 dsh 版本为 0.2.0：0.2 起 acp profile 才提供 PTC runtime（ptc-runtime），
 * 且会话事件为 v4。dsh 由 `npm install -g @deepseek-ai/dsh@next` 独立安装/升级，
 * 因此需要显式版本门；校验放在这里（会话启动与 runtimeInfo 两条路径共用，
 * 是启动链上最早拿到准确版本的位置）。
 */
export async function resolveDeepSeekHarnessProduct(
  options: DesktopRuntimeOptions = {},
): Promise<ResolvedDeepSeekHarnessProduct | undefined> {
  // Windows 只装、只用官方桌面版；没有桌面版就不工作，不回退 npm。
  if ((options.platform ?? process.platform) === 'win32') {
    // 官方只发 x64 安装包；ARM64 明确不支持，不尝试安装、不落 npm。
    if (effectiveWindowsArch(options) !== 'x64') {
      throw new Error(ARM64_UNSUPPORTED_MESSAGE)
    }
    const desktop = resolveDesktopDeepSeekHarness(options)
    if (!desktop) throw new Error(DESKTOP_RUNTIME_REQUIRED_MESSAGE)
    return desktop
  }
  const product = await resolveExternalProduct('dsh')
  if (!product) return undefined
  if (!isDeepSeekHarnessVersionSupported(product.version)) {
    throw new Error(
      `DeepSeek Harness 需要 0.2.0 或更高版本，当前版本为 ${product.version}，请先升级 dsh`,
    )
  }
  const node = await resolveExternalProduct('node')
  if (!node || !isDeepSeekHarnessNodeVersionSupported(node.version)) {
    throw new Error(
      'DeepSeek Harness 需要 Node.js ^22.19 或 >=24，当前版本为 ' +
        (node?.version ?? '不可用') +
        '，请先升级 Node.js',
    )
  }
  return { kind: 'npm', ...product, nodeExecutable: node.executable }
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
  if ((options.platform ?? process.platform) !== 'win32') return undefined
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
