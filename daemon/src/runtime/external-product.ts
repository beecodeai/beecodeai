import { closeSync, existsSync, openSync, readFileSync, readSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import {
  LoginShellCommandError,
  resolveLoginShellExecutable,
  runLoginShellProcess,
} from '../services/login-shell'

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
 * 按平台拼出真正要 spawn 的 invocation：Windows 用 ComSpec 启动 .cmd/.bat shim，Android 走登录
 * shell 的 exec 入口，其余平台直接 exec 目标。
 *
 * Android 上 daemon 跑在 ART 受管进程里（libbun 内嵌），兼容层的预载库只在该进程「被 exec 启动」
 * 时由 linker 加载；daemon 自己发起的 exec 是裸系统调用，兼容层没法分发——glibc 程序会
 * `ENOENT`（缺 PT_INTERP）。所以外部产品一律交给登录 shell 去 exec：shell 是带预载库启动的
 * 新进程，它 exec 目标时兼容层正常分发（glibc/musl 动态程序进 proot、`#!/usr/bin/env` 脚本
 * 改写解释器、Android 原生程序原样执行）。桌面端没有兼容层，直接 exec。
 *
 * 这里只拼 invocation、不关心命令做什么：版本探测与登录探测共用同一个入口，不按引擎写分支。
 */
export function buildExternalProductSpawnInvocation(
  platform: NodeJS.Platform,
  executable: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): { executable: string; args: string[] } {
  if (platform === 'win32') return buildExternalProductInvocation(executable, [...args], env)
  if (platform !== 'android') return { executable, args: [...args] }
  return {
    executable: resolveLoginShellExecutable(platform, env),
    // `exec "$@"` 让 shell 直接换成目标程序：参数按 argv 传递，不拼字符串、不需要转义。
    args: ['-c', 'exec "$@"', 'beecodeai-external-product', executable, ...args],
  }
}

/**
 * 目标程序「起不来」时，登录 shell 以 126/127 退出（兼容层的既定语义，见
 * deploy/android-runtime/README.md 的 linux-run 约定）。翻译回 spawn 语义，保持
 * 「命令无法启动 / 缺少系统依赖」的用户可见文案与诊断。
 */
function rethrowExternalProductStartFailure(
  error: unknown,
  platform: NodeJS.Platform,
  command: string,
): never {
  if (
    platform === 'android' &&
    error instanceof LoginShellCommandError &&
    error.kind === 'nonzero_exit' &&
    (error.exitCode === 126 || error.exitCode === 127)
  ) {
    throw new LoginShellCommandError(
      'spawn',
      `${command} version failed to start: ${error.message}`,
      {
        exitCode: error.exitCode,
        signal: error.signal,
        stderr: error.stderr,
      },
    )
  }
  throw error
}

/**
 * 只回答「产品可执行文件在哪」，不启动它。
 *
 * 登录探测要拿到绝对路径再交给兼容层入口（它有自己的环境：去掉 provider 变量），
 * 所以把发现这一步单独暴露；版本探测走 resolveExternalProduct。
 */
export async function resolveExternalProductPath(
  command: string,
  options: ResolveExternalProductOptions = {},
): Promise<string | undefined> {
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
  return candidates.find((candidate) => {
    if (platform !== 'win32') return posix.isAbsolute(candidate)
    if (!win32.isAbsolute(candidate)) return false
    return ['.com', '.exe', '.bat', '.cmd'].includes(win32.extname(candidate).toLowerCase())
  })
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
  // Synchronous discovery (runtimeInfo, install checks, credentials) retains 10s.
  return resolveProductVersion(command, options, 10_000)
}

/** Session startup can wait longer for a CLI or Node launched with cold files. */
export async function resolveSessionStartupProduct(
  command: string,
  options: ResolveExternalProductOptions = {},
): Promise<ExternalProduct | undefined> {
  return resolveProductVersion(command, options, 20_000)
}

async function resolveProductVersion(
  command: string,
  options: ResolveExternalProductOptions,
  timeoutMs: number,
): Promise<ExternalProduct | undefined> {
  const run = options.run ?? runLoginShellProcess
  const cwd = options.cwd ?? getBeecodeaiDir()
  const platform = options.platform ?? process.platform
  const executable = await resolveExternalProductPath(command, options)
  if (!executable) return undefined
  const versionInvocation = buildExternalProductSpawnInvocation(
    platform,
    executable,
    ['--version'],
    options.resolvedEnv ?? process.env,
  )
  let raw: Buffer
  try {
    raw = await run({
      cwd,
      executable: versionInvocation.executable,
      args: versionInvocation.args,
      ...(options.resolvedEnv ? { resolvedEnv: options.resolvedEnv } : {}),
      timeoutMs,
      maxOutputBytes: 16_384,
      captureStdout: true,
      discardStderr: true,
      label: `${command} version`,
    })
  } catch (error) {
    throw rethrowExternalProductStartFailure(error, platform, command)
  }
  const version = raw.toString('utf8').trim()
  if (!version) return undefined
  return { executable, version }
}
