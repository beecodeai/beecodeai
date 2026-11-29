import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { LoginShellCommandError, runLoginShellProcess } from '../services/login-shell'

interface ProductCommandOptions {
  cwd: string
  executable: string
  args: string[]
  resolvedEnv?: Readonly<Record<string, string>>
  timeoutMs: number
  maxOutputBytes: number
  captureStdout: true
  discardStderr?: boolean
  label: string
}

type ProductCommandRunner = (options: ProductCommandOptions) => Promise<Buffer>

export function buildExternalProductInvocation(
  executable: string,
  args: string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): { executable: string; args: string[] } {
  const extension = win32.extname(executable).toLowerCase()
  if (extension === '.bat' || extension === '.cmd') {
    return {
      executable: env.ComSpec ?? env.COMSPEC ?? 'cmd.exe',
      args: ['/d', '/s', '/c', executable, ...args],
    }
  }
  return { executable, args }
}

export interface WindowsNpmShim {
  /** shim 实际执行的 JS entry 绝对路径。 */
  entry: string
}

/**
 * 解析 Windows npm `.cmd`/`.bat` shim 要执行的 JS entry。
 *
 * `child_process.spawn` 不能直接启动 `.cmd`/`.bat`（Node 抛 EINVAL），经 cmd.exe 包装又会破坏
 * 含空格 / `&` / `%` 的参数。npm shim 调用 `%dp0%\node_modules\...\<entry>.js`，这里解析出该
 * entry，由调用方改用解析出的 node 直启。非 Windows 或非 shim 返回 undefined；是 shim 但解析失败
 * 时抛出（fail loud），避免回退成 EINVAL 后难以定位。
 */
export function resolveWindowsNpmShim(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): WindowsNpmShim | undefined {
  if (platform !== 'win32') return undefined
  const extension = win32.extname(executable).toLowerCase()
  if (extension !== '.cmd' && extension !== '.bat') return undefined
  let content: string
  try {
    content = readFileSync(executable, 'utf8')
  } catch (error) {
    throw new Error(
      `无法读取 Windows npm shim ${executable}：${error instanceof Error ? error.message : String(error)}`,
    )
  }
  const entry = content.match(/(node_modules\\[^"\r\n]+\.(?:js|cjs|mjs))/i)?.[1]
  if (!entry) {
    throw new Error(`无法从 Windows npm shim ${executable} 解析出 JS entry`)
  }
  return { entry: win32.join(win32.dirname(executable), entry) }
}

export interface ExternalProduct {
  executable: string
  version: string
}

/**
 * Node script entry of an npm-installed CLI, resolved so the caller can start
 * it with an explicit Node interpreter instead of its shebang.
 *
 * Windows .cmd/.bat shims are parsed by resolveWindowsNpmShim. On POSIX the bin
 * symlink is resolved; the target is accepted only when it is a Node script
 * (`.js/.cjs/.mjs`, or a `#!...node` shebang — npm packages such as
 * codebuddy install an extensionless JS). Native executables and plain shell
 * scripts return undefined and must be started directly.
 */
export function resolveNodeScriptEntry(
  executable: string,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (platform === 'win32') return resolveWindowsNpmShim(executable, platform)?.entry
  let real: string
  try {
    real = realpathSync(executable)
  } catch {
    return undefined
  }
  const extension = posix.extname(real).toLowerCase()
  if (extension === '.js' || extension === '.cjs' || extension === '.mjs') return real
  return isNodeShebang(real) ? real : undefined
}

function isNodeShebang(path: string): boolean {
  let fd: number | undefined
  try {
    fd = openSync(path, 'r')
    const buffer = Buffer.alloc(256)
    const read = readSync(fd, buffer, 0, buffer.length, 0)
    const firstLine = buffer.subarray(0, read).toString('utf8').split('\n', 1)[0] ?? ''
    return /^#!.*\bnode\b/.test(firstLine)
  } catch {
    return false
  } finally {
    if (fd !== undefined) closeSync(fd)
  }
}

interface ResolveExternalProductOptions {
  cwd?: string
  platform?: NodeJS.Platform
  resolvedEnv?: Readonly<Record<string, string>>
  run?: ProductCommandRunner
}

/**
 * Locate an external programming-engine product (its CLI and `--version`).
 *
 * Engine toolchains are machine/user-level global assets, so the default cwd is
 * the Daemon deployment data root: resolution must never depend on the caller's
 * cwd (e.g. a task workdir whose `.mise.toml` pins an incompatible Node).
 * Callers that need another location pass `cwd` explicitly.
 */
export async function resolveExternalProduct(
  command: string,
  options: ResolveExternalProductOptions = {},
): Promise<ExternalProduct | undefined> {
  const run = options.run ?? runLoginShellProcess
  const cwd = options.cwd ?? getBeecodeaiDir()
  const platform = options.platform ?? process.platform
  // Android 运行时没有 which；用 bash 内建 command -v 做同样的查找。
  const android = platform === 'android'
  let discovery: Buffer
  // Android 的 daemon PATH 只有系统目录；这里按固定顺序直接命中，不走 which/command -v
  // （发现用的 bash 走 systemLoginPath，PATH 里既没有 $PREFIX 也没有 ~/.local/bin）：
  //   1) $PREFIX/bin      随 APK 预装的引擎（Pi）
  //   2) ~/.local/bin     用户按需安装的引擎（npm -g --prefix ~/.local）
  const runtimePrefix = process.env.PREFIX || posix.dirname(posix.dirname(process.execPath))
  // 用户目录以 HOME 为准（Android 由系统注入）。Bun 的 os.homedir() 只认进程启动时的 HOME，
  // 运行期再改不生效；直接用它会让运行期改 HOME 的调用方（含单测）指到真实用户目录。
  const userHome = process.env.HOME || homedir()
  const androidBin = android
    ? ([`${runtimePrefix}/bin/${command}`, posix.join(userHome, '.local', 'bin', command)].find(
        (candidate) => existsSync(candidate),
      ) ?? null)
    : null
  if (androidBin) {
    discovery = Buffer.from(`${androidBin}\n`)
  } else
    try {
      discovery = await run({
        cwd,
        executable: android
          ? `${runtimePrefix}/bin/bash`
          : platform === 'win32'
            ? 'where.exe'
            : 'which',
        args: android ? ['-c', `command -v ${command}`] : [command],
        ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
        timeoutMs: 5_000,
        maxOutputBytes: 4_096,
        captureStdout: true,
        discardStderr: true,
        label: `${command} executable discovery`,
      })
    } catch (error) {
      if (
        error instanceof LoginShellCommandError &&
        error.kind === 'nonzero_exit' &&
        error.exitCode === 1 &&
        error.signal == null &&
        error.message.startsWith(`${command} executable discovery failed`)
      ) {
        return undefined
      }
      throw error
    }
  const candidates = discovery
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  const executable = candidates.find((candidate) => {
    if (platform !== 'win32') return posix.isAbsolute(candidate)
    if (!win32.isAbsolute(candidate)) return false
    return ['.com', '.exe', '.bat', '.cmd'].includes(win32.extname(candidate).toLowerCase())
  })
  if (!executable) return undefined
  const versionInvocation =
    platform === 'win32'
      ? buildExternalProductInvocation(executable, ['--version'], options.resolvedEnv)
      : { executable, args: ['--version'] }
  const version = (
    await run({
      cwd,
      executable: versionInvocation.executable,
      args: versionInvocation.args,
      ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
      timeoutMs: 10_000,
      maxOutputBytes: 16_384,
      captureStdout: true,
      discardStderr: true,
      label: `${command} version`,
    })
  )
    .toString('utf8')
    .trim()
  if (!version) return undefined
  return { executable, version }
}
