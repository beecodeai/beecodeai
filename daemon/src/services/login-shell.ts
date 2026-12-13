import { type ChildProcess, spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { createLoginEnvironmentFingerprint, LoginEnvironmentManager } from './login-environment'

export const SYSTEM_LOGIN_PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

/**
 * Android 没有 FHS 目录，登录环境的 PATH 必须指向运行时自带的 bin。
 *
 * 最前面是 $HOME/.local/linux/bin：用户把「明确要按 Linux 方式跑」的程序放这里，
 * 兼容层按目录判定（登录 shell 拿不到 Java 侧的 PATH，必须在真正生效的这里加）。
 * 用户显式放进去的程序优先于内置同名命令——这个目录的语义就是「用户明确选择」。
 */
function systemLoginPath(platform: NodeJS.Platform): string {
  if (platform === 'android') {
    const prefix = process.env.PREFIX
    // 用户 pkg/apt 装的前缀排核心 bin 之前：核心自带 pkg 脚本但没有 apt，用户 bin 在后时
    // pkg 会命中核心脚本再失败；用户装的同名工具盖住核心同名命令是 Termux 环境的预期。
    const userPrefix = process.env.BEE_TERMUX_USER_PREFIX
    const linuxBin = join(homedir(), '.local/linux/bin')
    const parts = [
      linuxBin,
      userPrefix ? `${userPrefix}/bin` : '',
      prefix ? `${prefix}/bin` : '',
      '/system/bin',
    ].filter(Boolean)
    return parts.join(':')
  }
  return SYSTEM_LOGIN_PATH
}
/**
 * 固定的 bash 登录协议：先让 bash 以登录 shell 头衔执行，source 完核心 rc 后，
 * 在 exec 用户命令前把 PREFIX 切到用户前缀（仅 Android，BEE_TERMUX_USER_PREFIX 只在 Android 存在）。
 *
 * 不能改启动环境里的 PREFIX：核心 /etc/profile 与 bash.bashrc 用 $PREFIX source profile.d 与补全，
 * 换了就会 source 用户前缀的 rc，是行为变化。命令阶段才切，用户/AI 脚本写 $PREFIX 落到用户前缀；
 * 核心程序在被 exec 时由预载库切回核心环境。
 */
const COMMAND_PREFIX_EXPORT =
  // biome-ignore lint/suspicious/noTemplateCurlyInString: 这是 bash 片段，变量占位符必须留给 bash 展开
  'if [ -n "${BEE_TERMUX_USER_PREFIX:-}" ]; then PREFIX=$BEE_TERMUX_USER_PREFIX; export PREFIX; fi; '
export const BASH_LOGIN_EXEC_SCRIPT =
  'case "$1" in --stdout-stderr-fd3-fd4) shift; ' +
  COMMAND_PREFIX_EXPORT +
  'exec "$@" >&3 2>&4 ;; --stdout-fd3) shift; ' +
  COMMAND_PREFIX_EXPORT +
  'exec "$@" >&3 ;; --stdout-marker) marker=$2; shift 2; printf "%s" "$marker"; ' +
  COMMAND_PREFIX_EXPORT +
  'exec "$@" ;; --) shift; ' +
  COMMAND_PREFIX_EXPORT +
  'exec "$@" ;; *) exit 64 ;; esac'

/** Product-owned bin directory that must lead PATH, before user/rc entries. */
export function productBinDir(platform: NodeJS.Platform, home: string = homedir()): string {
  return platform === 'win32' ? join(home, '.local') : join(home, '.local', 'bin')
}

/**
 * Put the product bin directory first and keep the captured PATH order intact.
 * System directories are only appended when the captured PATH lost them, so a
 * user toolchain (mise/Homebrew/conda/nvm) is never shadowed by /usr/bin.
 *
 * Applied after the login environment capture (not in the build seed) because the
 * Windows registry PATH would overwrite the seed, and every consumer (install,
 * probe, worker) must read the same merged PATH.
 */
export function mergeProductPath(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const separator = platform === 'win32' ? ';' : ':'
  const existing = (env.PATH ?? '').split(separator).filter(Boolean)
  const fallback = platform === 'win32' ? [] : systemLoginPath(platform).split(':')
  const gitDirs =
    platform === 'win32'
      ? [join(homedir(), '.local', 'git', 'cmd'), join(homedir(), '.local', 'git', 'bin')]
      : []
  env.PATH = [
    ...new Set([
      productBinDir(platform),
      // Android 的 ~/.local/linux/bin 紧跟产品 bin：登录 shell 的 rc 可能重排 PATH，
      // 不能只靠 seed 的顺序；它排在用户前缀之前，用户显式选择的程序优先。
      ...(platform === 'android' ? [join(homedir(), '.local/linux/bin')] : []),
      ...gitDirs,
      ...windowsEngineDirs(platform),
      ...existing,
      ...fallback,
    ]),
  ].join(separator)
  return env
}

/**
 * Windows 上各引擎安装器的默认目录。
 *
 * 这些引擎会把自己的目录写进用户 PATH，但 daemon 重启前进程 PATH 里没有它们；
 * Windows 侧又不再读注册表（360 拦 PowerShell，reg query 走 GBK 代码页），
 * 所以把已知目录直接并进环境，让 status / manage / worker 三条链路同时看得见。
 * 代价：装在自定义目录的引擎不可见（写进验收文档的已知限制）。
 */
function windowsEngineDirs(platform: NodeJS.Platform): string[] {
  if (platform !== 'win32') return []
  const home = homedir()
  const localAppData = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local')
  return [
    join(home, '.kimi-code', 'bin'),
    join(home, '.mimocode', 'bin'),
    join(localAppData, 'qwen-code', 'bin'),
  ]
}

interface BuildLoginSeedOptions {
  sourceEnv?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
}

/**
 * App 运行时（Android 由 RuntimeEnvironment 注入）必须一路传到 Agent shell 的变量。
 *
 * 登录 shell 不会自己产生这些：LD_PRELOAD 与 TERMUX__PREFIX 决定 `#!/usr/bin/env node`
 * 这类 shebang 能否执行（Android 没有 /usr/bin/env，靠 termux-exec 改写），CA 变量决定 HTTPS
 * 握手，TMPDIR 是 App 沙箱里唯一可写临时目录，TZDIR 指向随包解出的 IANA 时区数据（ccusage 的
 * --timezone 需要它）。git 的 exec-path/template 不在这里传：核心 `bin/git` 是安装期生成的
 * 包装脚本，自己按核心前缀给（见 RuntimeInstaller.ensureGitShim），进不进登录 shell 都成立。
 * 不进 seed 就到不了 worker / Agent shell —— 实测漏掉时 Agent 里 LD_PRELOAD 为空，
 * git / gh 包装脚本直接报 `/usr/bin/env: bad interpreter`。
 */
const RUNTIME_ENV_KEYS = [
  'LD_PRELOAD',
  'TERMUX__PREFIX',
  'TERMUX_APP__DATA_DIR',
  'BEE_TERMUX_USER_PREFIX',
  'BEE_TERMUX_ROOTFS',
  'BEE_TERMUX_HOME',
  'PREFIX',
  'GIT_SSH',
  'SSL_CERT_FILE',
  'CURL_CA_BUNDLE',
  'GIT_SSL_CAINFO',
  'TMPDIR',
  // 每个 Android 构建自己的 adb server 端口；不进 seed 时 Agent 里的 adb 会回到 5037，
  // 和另一个构建的 adb server 抢同一个端口。
  'ANDROID_ADB_SERVER_PORT',
  'TZDIR',
  'LD_LIBRARY_PATH',
  'npm_config_registry',
  'PIP_INDEX_URL',
  'PIP_TRUSTED_HOST',
  'PIP_DISABLE_PIP_VERSION_CHECK',
  'TERMUX_PKG_NO_MIRROR_SELECT',
] as const

export function buildLoginSeed(options: BuildLoginSeedOptions = {}): Record<string, string> {
  const source = options.sourceEnv ?? process.env
  const platform = options.platform ?? process.platform
  if (platform === 'win32') return buildWindowsLoginSeed(source)
  const seed: Record<string, string> = {
    HOME: required(source, 'HOME'),
    USER: required(source, 'USER'),
    LOGNAME: required(source, 'LOGNAME'),
    SHELL: source.SHELL || resolveLoginShellExecutable(platform, source),
    PATH: systemLoginPath(platform),
  }

  copyIfPresent(source, seed, 'LANG')
  copyIfPresent(source, seed, 'LANGUAGE')
  copyIfPresent(source, seed, 'BUN_FEATURE_FLAG_NO_ORPHANS')
  for (const key of Object.keys(source)
    .filter((key) => key.startsWith('LC_'))
    .sort()) {
    copyIfPresent(source, seed, key)
  }
  for (const key of RUNTIME_ENV_KEYS) copyIfPresent(source, seed, key)
  // OPENSSL_CONF 只由 Android 运行时（RuntimeEnvironment）注入，用来绕开 Node 被编译死的
  // Termux 默认配置目录；只对 Android 透传，其它平台登录 shell 环境与改动前完全一致。
  if (platform === 'android') copyIfPresent(source, seed, 'OPENSSL_CONF')
  return seed
}

function buildWindowsLoginSeed(source: NodeJS.ProcessEnv): Record<string, string> {
  const seed: Record<string, string> = {
    LOCALAPPDATA: requiredCaseInsensitive(source, 'LOCALAPPDATA'),
    SystemRoot: requiredCaseInsensitive(source, 'SystemRoot'),
    ComSpec: requiredCaseInsensitive(source, 'ComSpec'),
    PATH: requiredCaseInsensitive(source, 'PATH'),
  }
  for (const key of [
    'HOME',
    'USER',
    'LOGNAME',
    'USERPROFILE',
    'HOMEDRIVE',
    'HOMEPATH',
    'APPDATA',
    'PROGRAMDATA',
    'PATHEXT',
    'TEMP',
    'TMP',
    'LANG',
    'LANGUAGE',
    'BUN_FEATURE_FLAG_NO_ORPHANS',
  ]) {
    copyCaseInsensitiveIfPresent(source, seed, key)
  }
  for (const key of Object.keys(source)
    .map((key) => key.toUpperCase())
    .filter((key) => key.startsWith('LC_'))
    .sort()) {
    copyCaseInsensitiveIfPresent(source, seed, key)
  }
  return seed
}

export interface LoginShellInvocation {
  executable: string
  args: string[]
  cwd: string
  env: NodeJS.ProcessEnv
}

export function buildLoginShellInvocation(options: {
  platform?: NodeJS.Platform
  cwd: string
  executable: string
  args?: string[]
  env: NodeJS.ProcessEnv
  stdoutFd3?: boolean
  stderrFd4?: boolean
  stdoutMarker?: string
}): LoginShellInvocation {
  const platform = options.platform ?? process.platform
  return {
    executable: resolveLoginShellExecutable(platform, options.env),
    args: [
      '-lic',
      BASH_LOGIN_EXEC_SCRIPT,
      'beecodeai-login',
      options.stderrFd4
        ? '--stdout-stderr-fd3-fd4'
        : options.stdoutFd3
          ? '--stdout-fd3'
          : options.stdoutMarker
            ? '--stdout-marker'
            : '--',
      ...(options.stdoutMarker ? [options.stdoutMarker] : []),
      options.executable,
      ...(options.args ?? []),
    ],
    cwd: options.cwd,
    env: options.env,
  }
}

export type LoginShellOutputHandler = (chunk: Buffer) => void

export async function runLoginShellCommand(options: {
  cwd: string
  command: string
  timeoutMs: number
  maxOutputBytes?: number
  captureStdout?: boolean
  captureStderr?: boolean
  onStdout?: LoginShellOutputHandler
  onStderr?: LoginShellOutputHandler
  env?: NodeJS.ProcessEnv
  resolvedEnv?: Readonly<Record<string, string>>
  label: string
}): Promise<Buffer> {
  const commandArgs = ['-euo', 'pipefail', '-c', options.command, options.label]
  return runLoginShellProcess({
    cwd: options.cwd,
    executable: resolveLoginShellExecutable(process.platform, options.env ?? process.env),
    args: commandArgs,
    timeoutMs: options.timeoutMs,
    maxOutputBytes: options.maxOutputBytes,
    captureStdout: options.captureStdout,
    captureStderr: options.captureStderr,
    onStdout: options.onStdout,
    onStderr: options.onStderr,
    env: options.env,
    resolvedEnv: options.resolvedEnv,
    label: options.label,
  })
}

/**
 * 核心运行时前缀：daemon 自己就在 `<prefix>/bin/bun` 下。
 *
 * 调用方传进来的 env 可能只是登录种子（没有 PREFIX），所以优先读 daemon 进程环境，
 * 再退到 bun 自身位置推导出的 runtime 根。
 */
export function resolveCorePrefix(
  source: Readonly<Record<string, string | undefined>> = process.env,
  execPath: string = process.execPath,
): string | undefined {
  const fromEnv = process.env.PREFIX || source.PREFIX
  if (fromEnv) return fromEnv
  return execPath.startsWith('/') ? dirname(dirname(execPath)) : undefined
}

export function resolveLoginShellExecutable(
  platform: NodeJS.Platform,
  source: NodeJS.ProcessEnv,
): string {
  if (platform === 'darwin') return '/bin/zsh'
  if (platform === 'win32') return source.ComSpec || process.env.ComSpec || 'cmd.exe'
  if (platform === 'android') {
    const prefix = resolveCorePrefix(source)
    if (prefix) return `${prefix}/bin/bash`
    return '/system/bin/sh'
  }
  return source.SHELL || '/bin/bash'
}

/**
 * 外部程序的统一入口：Android 上交给兼容层的显式分发入口 `linux-run`，其它平台直接执行。
 *
 * 接入器跑在 App 进程里（libbun 内嵌），进程自身不加载兼容层的预载库，它发起的 exec 是裸
 * 系统调用、不会按程序类型分发：静态 Go 读不到 resolv.conf、用户前缀的 bionic 程序 CANNOT LINK、
 * `#!/usr/bin/env` 脚本直接 ENOENT。`linux-run` 自己判定目标类型（原生 / 用户前缀 / 外部 Linux /
 * 脚本 shebang），再决定原生 execv 还是进 proot——不依赖调用方环境里有没有预载库。
 */
export function buildForeignCommandInvocation(
  platform: NodeJS.Platform,
  executable: string,
  args: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): { executable: string; args: string[] } {
  // 桌面端没有兼容层，直接执行目标（零行为变化）。
  if (platform !== 'android') return { executable, args: [...args] }
  const prefix = resolveCorePrefix(env)
  if (!prefix) return { executable, args: [...args] }
  return {
    executable: `${prefix}/bin/linux-run`,
    // `--` 让目标命令自己以 `-` 开头时也不会被当成入口选项。
    args: ['--', executable, ...args],
  }
}

/**
 * 产品自带 coreutils 的绝对路径。
 *
 * 接入器的 PATH 只有系统目录（用户 pkg 前缀存在时还可能排在前面），裸调 `cp`/`du` 要么
 * 找不到、要么命中用户前缀里 RUNPATH 写死假前缀的二进制（CANNOT LINK）。CoW 探测与 workdir
 * 缓存是产品内部实现，固定用随包 coreutils；桌面端不变。
 */
export function coreutilPath(
  name: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  if (process.platform !== 'android') return name
  const prefix = resolveCorePrefix(env)
  return prefix ? `${prefix}/bin/${name}` : name
}

export interface LoginShellCommandOutput {
  stdout: Buffer
  stderr: Buffer
}

export type LoginShellCommandFailureKind =
  | 'spawn'
  | 'timeout'
  | 'output_overflow'
  | 'nonzero_exit'
  | 'cleanup'

export class LoginShellCommandError extends Error {
  constructor(
    public readonly kind: LoginShellCommandFailureKind,
    message: string,
    public readonly details: {
      exitCode?: number | null
      signal?: NodeJS.Signals | null
      stream?: 'stdout' | 'stderr'
      maxBytes?: number
      stderr?: Buffer
      cleanupCode?: string
      originalKind?: Exclude<LoginShellCommandFailureKind, 'cleanup'>
    } = {},
  ) {
    super(message)
    this.name = 'LoginShellCommandError'
  }

  get exitCode(): number | null | undefined {
    return this.details.exitCode
  }

  get signal(): NodeJS.Signals | null | undefined {
    return this.details.signal
  }

  get stream(): 'stdout' | 'stderr' | undefined {
    return this.details.stream
  }

  get maxBytes(): number | undefined {
    return this.details.maxBytes
  }

  get stderr(): Buffer | undefined {
    return this.details.stderr
  }
}

const loginEnvironmentManager = new LoginEnvironmentManager({
  collect: ({ cwd, key }) => collectLoginEnvironment(cwd, buildLoginSeed(), key),
  fingerprint: ({ cwd }) => createLoginEnvironmentFingerprint(cwd),
})

/**
 * Android 上把给「使用者」用的环境里的 PREFIX 换成用户前缀。
 *
 * 只处理采集完成后的返回值（worker / Agent shell / 命令环境），不改采集时的 seed：
 * 采集用的登录 shell 仍以核心 PREFIX 启动，source 的是核心 profile/profile.d/bash.bashrc。
 * runLoginShellProcess 的命令另有登录协议（BASH_LOGIN_EXEC_SCRIPT）在 exec 前切 PREFIX。
 *
 * npm 的全局目录跟 PREFIX 走；PREFIX 切成用户前缀后，npm 会读用户前缀的
 * etc/npmrc（没有）并把全局包装进用户前缀，而用户前缀会随 Termux 环境更新被动到。
 * 全局包必须落 $HOME/.local（45518 的落点，写在核心 etc/npmrc 的 prefix=）。
 * 所以切 PREFIX 的同时把 npm 的 globalconfig 指到核心 etc/npmrc：不覆盖用户自己的
 * ~/.npmrc（它的优先级仍高于 globalconfig）。
 */
export function withUserCommandPrefix<T extends Record<string, string | undefined>>(
  env: T,
  platform: NodeJS.Platform = process.platform,
  userPrefix: string | undefined = process.env.BEE_TERMUX_USER_PREFIX,
): T {
  if (platform !== 'android' || !userPrefix) return env
  const corePrefix = env.PREFIX && env.PREFIX !== userPrefix ? env.PREFIX : process.env.PREFIX
  const npmGlobalConfig = corePrefix ? `${corePrefix}/etc/npmrc` : undefined
  return npmGlobalConfig
    ? { ...env, PREFIX: userPrefix, npm_config_globalconfig: npmGlobalConfig }
    : { ...env, PREFIX: userPrefix }
}

export function getLoginEnvironment(cwd: string): Promise<Readonly<Record<string, string>>> {
  return loginEnvironmentManager.getGlobal(cwd).then(withUserCommandPrefix)
}

export function getRepoLoginEnvironment(
  repoId: number | string,
  cwd: string,
): Promise<Readonly<Record<string, string>>> {
  return loginEnvironmentManager.getRepo(repoId, cwd).then(withUserCommandPrefix)
}

export function getAgentWorkdirLoginEnvironment(
  taskId: number | string,
  agentId: number | string,
  cwd: string,
): Promise<Readonly<Record<string, string>>> {
  return loginEnvironmentManager.getAgentWorkdir(taskId, agentId, cwd).then(withUserCommandPrefix)
}

export function clearLoginEnvironmentCache(): void {
  loginEnvironmentManager.clear()
}

async function collectLoginEnvironment(
  cwd: string,
  env: NodeJS.ProcessEnv,
  owner = `explicit:${cwd}`,
): Promise<Record<string, string>> {
  if (process.platform === 'win32') {
    const result = Object.fromEntries(
      Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
    )
    // 不读注册表：PATH 由进程环境 + 产品目录 + 已知引擎目录拼出（mergeProductPath）。
    // profile 只补其它变量，且必须短超时，失败直接跳过。
    const profileEnv = await readWindowsProfileEnvironment(cwd, result, 1_500)
    return mergeProductPath(profileEnv, 'win32')
  }
  const marker = `beecodeai-env-${randomUUID()}\n`
  // Android 没有 /usr/bin/env；直接用 bash 遍历环境变量输出 NUL 分隔的 env -0 等价物。
  const android = process.platform === 'android'
  // biome-ignore lint/suspicious/noTemplateCurlyInString: bash 的间接取值，不是 JS 模板
  const androidEnvDump = 'for n in $(compgen -e); do printf \'%s=%s\\0\' "$n" "${!n}"; done'
  const invocation = buildLoginShellInvocation({
    cwd,
    executable: android ? resolveLoginShellExecutable('android', env) : '/usr/bin/env',
    args: android ? ['-c', androidEnvDump] : ['-0'],
    env,
    stdoutMarker: marker,
  })
  return new Promise((resolve, reject) => {
    const child = spawn(invocation.executable, invocation.args, {
      cwd: invocation.cwd,
      env: invocation.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let outputBytes = 0
    let stderrBytes = 0
    let overflowed = false
    const failOverflow = (stream: 'stdout' | 'stderr') => {
      if (overflowed) return
      overflowed = true
      killProcessTree(child)
      reject(
        new LoginShellCommandError(
          'output_overflow',
          `login environment ${stream} exceeded 4 MiB`,
          { stream, maxBytes: 4 * 1024 * 1024 },
        ),
      )
    }
    child.stdout?.on('data', (chunk) => {
      const buffer = Buffer.from(chunk)
      outputBytes += buffer.length
      if (outputBytes > 4 * 1024 * 1024) failOverflow('stdout')
      else stdout.push(buffer)
    })
    child.stderr?.on('data', (chunk) => {
      const buffer = Buffer.from(chunk)
      stderrBytes += buffer.length
      if (stderrBytes > 4 * 1024 * 1024) failOverflow('stderr')
      else stderr.push(buffer)
    })
    const timer = setTimeout(() => {
      killProcessTree(child)
      reject(new LoginShellCommandError('timeout', `login environment timed out after 15000ms`))
    }, 15_000)
    child.once('error', (error) => {
      clearTimeout(timer)
      reject(
        new LoginShellCommandError('spawn', `login environment failed to start: ${error.message}`),
      )
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (overflowed) return
      const diagnostics = filterLoginShellWarnings(Buffer.concat(stderr))
      if (diagnostics.length > 0) {
        console.warn(`[login-environment] ${owner}: ${diagnostics.toString('utf8').trimEnd()}`)
      }
      if (code !== 0) {
        const diagnostic = diagnostics.toString('utf8').trim()
        reject(
          new LoginShellCommandError(
            'nonzero_exit',
            `login environment failed with ${signal ? `signal ${signal}` : `exit code ${code}`}${diagnostic ? `: ${diagnostic}` : ''}`,
            { exitCode: code, signal, stderr: diagnostics },
          ),
        )
        return
      }
      const output = Buffer.concat(stdout)
      const markerBytes = Buffer.from(marker)
      const markerIndex = output.indexOf(markerBytes)
      if (markerIndex < 0) {
        reject(new LoginShellCommandError('nonzero_exit', 'login environment marker was missing'))
        return
      }
      const values = output.subarray(markerIndex + markerBytes.length).toString('utf8')
      const result: Record<string, string> = {}
      for (const entry of values.split('\0')) {
        const separator = entry.indexOf('=')
        if (separator > 0) result[entry.slice(0, separator)] = entry.slice(separator + 1)
      }
      resolve(mergeProductPath(result, process.platform))
    })
  })
}

async function readWindowsProfileEnvironment(
  cwd: string,
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
): Promise<Record<string, string>> {
  const marker = 'BEECODEAI_WINDOWS_ENV|'
  try {
    const output = await runLoginShellProcess({
      cwd,
      executable: 'powershell.exe',
      args: [
        '-NoLogo',
        '-NonInteractive',
        '-Command',
        `$json=Get-ChildItem Env: | Sort-Object Name | ForEach-Object { [PSCustomObject]@{name=$_.Name;value=$_.Value} } | ConvertTo-Json -Compress; [Console]::Out.Write(${JSON.stringify(marker)}+$json)`,
      ],
      timeoutMs,
      maxOutputBytes: 4 * 1024 * 1024,
      captureStdout: true,
      resolvedEnv: env,
      label: 'Windows PowerShell profile environment discovery',
    })
    const text = output.toString('utf8')
    const markerIndex = text.lastIndexOf(marker)
    if (markerIndex < 0) return { ...env }
    const rows = JSON.parse(text.slice(markerIndex + marker.length)) as Array<{
      name: string
      value: string
    }>
    return Object.fromEntries(rows.map((row) => [row.name, row.value]))
  } catch {
    return { ...env }
  }
}

function filterLoginShellWarnings(stderr: Buffer): Buffer {
  return Buffer.from(
    stderr
      .toString('utf8')
      .split(/(?<=\n)/)
      .filter((line) => !isKnownBashJobControlWarning(line))
      .join(''),
  )
}

/**
 * bash 在非 TTY 会话里设终端进程组会失败，错误文案随平台/内核不同：Linux 是
 * "Inappropriate ioctl for device"，Android 上是 "Permission denied"。两种都是噪音，
 * 不影响登录环境采集结果。
 */
export function isKnownBashJobControlWarning(line: string): boolean {
  const message = line.replace(/\r?\n$/, '')
  return (
    /^(?:[^:\r\n]+: )?cannot set terminal process group \(-?\d+\): (?:Inappropriate ioctl for device|Permission denied)$/.test(
      message,
    ) || /^(?:[^:\r\n]+: )?no job control in this shell$/.test(message)
  )
}

function killProcessTree(child: {
  pid?: number
  kill: (signal?: NodeJS.Signals) => boolean
}): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch {
      // Fall through when the process exited before the group signal.
    }
  }
  child.kill('SIGKILL')
}

/** `close` 迟迟不来时，等管道排空的上限；到点主动断开 stdio 结算。 */
const STDIO_DRAIN_TIMEOUT_MS = 2_000

/** taskkill 是同步阻塞调用，给它一个上界，避免它卡住时冻死 daemon 的事件循环。 */
const TASKKILL_TIMEOUT_MS = 5_000

function killCommandProcessTree(child: {
  pid?: number
  kill: (signal?: NodeJS.Signals) => boolean
}): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, 'SIGKILL')
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
  }
  // Windows 上 git 是「包装器 → 真 git」两层：child.kill 只杀得到包装器，真 git 继续持有
  // 继承来的 stdout/stderr，close 永远不到。taskkill /T 按进程树杀，且必须在包装器还活着
  // 时做（包装器一死就枚举不到子孙）。
  if (process.platform === 'win32' && child.pid) {
    try {
      // 必须带 timeout：spawnSync 是同步阻塞，taskkill 卡住会冻死整个 daemon 的事件循环。
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: TASKKILL_TIMEOUT_MS,
      })
    } catch {
      // 树杀失败不改变结算路径：exit 之后仍会有界结算兜底。
    }
  }
  child.kill('SIGKILL')
}

async function cleanupExitedProcessGroup(child: { pid?: number }): Promise<void> {
  if (process.platform === 'win32' || !child.pid) return
  try {
    process.kill(-child.pid, 0)
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error
    return
  }

  const deadline = Date.now() + 1_000
  while (Date.now() < deadline) {
    try {
      process.kill(-child.pid, 0)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return
      throw error
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`login shell process group ${child.pid} survived SIGKILL`)
}

interface LoginShellProcessOptions {
  cwd: string
  executable: string
  args?: string[]
  timeoutMs: number
  maxOutputBytes?: number
  maxStderrBytes?: number
  captureStdout?: boolean
  captureStderr?: boolean
  /** 不捕获也不消费 stderr 时，丢弃它而不是 inherit 到 daemon 进程（探测未命中会打印噪音）。 */
  discardStderr?: boolean
  /** 流式回调：即使不捕获，也能在数据到达时消费输出（用于有界尾缓冲）。 */
  onStdout?: LoginShellOutputHandler
  onStderr?: LoginShellOutputHandler
  env?: NodeJS.ProcessEnv
  resolvedEnv?: Readonly<Record<string, string>>
  label: string
}

export function runLoginShellProcess(
  options: LoginShellProcessOptions & { captureStderr: true },
): Promise<LoginShellCommandOutput>
export function runLoginShellProcess(options: LoginShellProcessOptions): Promise<Buffer>
export function runLoginShellProcess(
  options: LoginShellProcessOptions,
): Promise<Buffer | LoginShellCommandOutput> {
  const environment = options.resolvedEnv
    ? Promise.resolve(options.resolvedEnv)
    : options.env
      ? collectLoginEnvironment(options.cwd, options.env)
      : getLoginEnvironment(options.cwd)
  const captureStdout = options.captureStdout ?? false
  const captureStderr = options.captureStderr ?? false
  const pipeStdout = captureStdout || options.onStdout !== undefined
  const pipeStderr = captureStderr || options.onStderr !== undefined
  return environment.then(
    (runtimeEnv) =>
      new Promise<Buffer | LoginShellCommandOutput>((resolve, reject) => {
        // 对“存在但无法执行”的二进制（如 CPU 架构不匹配，macOS 返回 EBADARCH），
        // child_process.spawn() 会同步抛错；这里转成 LoginShellCommandError，
        // 避免原始错误绕过下面的 error/close 分类。
        let child: ChildProcess
        // Android 上交给兼容层的显式入口：接入器进程自身不带预载库，直接 exec 目标不会分发。
        const invocation = buildForeignCommandInvocation(
          process.platform,
          options.executable,
          options.args ?? [],
          runtimeEnv,
        )
        try {
          child = spawn(invocation.executable, invocation.args, {
            cwd: options.cwd,
            env: runtimeEnv,
            stdio: [
              'ignore',
              pipeStdout ? 'pipe' : 'ignore',
              pipeStderr ? 'pipe' : options.discardStderr ? 'ignore' : 'inherit',
            ],
            detached: process.platform !== 'win32',
            windowsHide: true,
          })
        } catch (error) {
          reject(
            new LoginShellCommandError(
              'spawn',
              `${options.label} failed to start: ${error instanceof Error ? error.message : String(error)}`,
            ),
          )
          return
        }
        const stdoutChunks: Buffer[] = []
        const stderrChunks: Buffer[] = []
        let stdoutBytes = 0
        let stderrBytes = 0
        let settled = false
        let outputError: LoginShellCommandError | undefined
        let cleanup: Promise<void> = Promise.resolve()
        let cleanupFailure: Error | undefined
        const stdout = pipeStdout ? child.stdout : undefined
        const stderr = pipeStderr ? child.stderr : undefined

        stdout?.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          options.onStdout?.(buffer)
          if (!captureStdout) return
          stdoutBytes += buffer.length
          if (stdoutBytes > (options.maxOutputBytes ?? Number.POSITIVE_INFINITY)) {
            failCommand(
              new LoginShellCommandError(
                'output_overflow',
                `${options.label} stdout exceeded ${options.maxOutputBytes} bytes`,
                { stream: 'stdout', maxBytes: options.maxOutputBytes },
              ),
            )
            return
          }
          stdoutChunks.push(buffer)
        })
        stderr?.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          options.onStderr?.(buffer)
          if (!captureStderr) return
          stderrBytes += buffer.length
          if (stderrBytes > (options.maxStderrBytes ?? Number.POSITIVE_INFINITY)) {
            failCommand(
              new LoginShellCommandError(
                'output_overflow',
                `${options.label} stderr exceeded ${options.maxStderrBytes} bytes`,
                { stream: 'stderr', maxBytes: options.maxStderrBytes },
              ),
            )
            return
          }
          stderrChunks.push(buffer)
        })
        const timer = setTimeout(() => {
          failCommand(
            new LoginShellCommandError(
              'timeout',
              `${options.label} timed out after ${options.timeoutMs}ms`,
            ),
          )
        }, options.timeoutMs)

        child.once('error', (error) => {
          finish(
            new LoginShellCommandError(
              'spawn',
              `${options.label} failed to start: ${error.message}`,
            ),
          )
        })
        let drainTimer: NodeJS.Timeout | undefined
        child.once('exit', (code, signal) => {
          clearTimeout(timer)
          cleanup = cleanupExitedProcessGroup(child).catch((error) => {
            cleanupFailure = createCleanupFailure(error, code, signal)
            finish(cleanupFailure)
          })
          // 直接子进程退出后，孙进程可能还占着继承来的 stdout/stderr，而 close 等的是管道
          // 全部关闭 —— 那可能永远不来（Windows 的 git 包装器被杀、真 git 活着）。给管道
          // 一个排空窗口，到点主动断开并结算，避免整条 prepare 永久悬挂在 await 上。
          drainTimer = setTimeout(() => {
            stdout?.destroy()
            stderr?.destroy()
            void settleFromExit(code, signal)
          }, STDIO_DRAIN_TIMEOUT_MS)
        })
        child.once('close', (code, signal) => {
          clearTimeout(drainTimer)
          void settleFromExit(code, signal)
        })

        async function settleFromExit(
          code: number | null,
          signal: NodeJS.Signals | null,
        ): Promise<void> {
          await cleanup
          if (cleanupFailure) {
            finish(cleanupFailure)
            return
          }
          if (outputError) {
            finish(
              new LoginShellCommandError(outputError.kind, outputError.message, {
                ...outputError.details,
                stderr: Buffer.concat(stderrChunks),
              }),
            )
            return
          }
          if (code !== 0) {
            finish(
              new LoginShellCommandError(
                'nonzero_exit',
                `${options.label} failed with ${signal ? `signal ${signal}` : `exit code ${code}`}`,
                { exitCode: code, signal, stderr: Buffer.concat(stderrChunks) },
              ),
            )
            return
          }
          const result = Buffer.concat(stdoutChunks)
          finish(
            undefined,
            captureStderr ? { stdout: result, stderr: Buffer.concat(stderrChunks) } : result,
          )
        }

        function finish(
          error?: Error,
          result: Buffer | LoginShellCommandOutput = Buffer.alloc(0),
        ): void {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (error) reject(error)
          else resolve(result)
        }

        function failCommand(error: LoginShellCommandError): void {
          if (settled || outputError) return
          outputError = error
          try {
            killCommandProcessTree(child)
          } catch (cleanupError) {
            cleanupFailure = createCleanupFailure(cleanupError)
            finish(cleanupFailure)
          }
        }

        function createCleanupFailure(
          error: unknown,
          exitCode?: number | null,
          signal?: NodeJS.Signals | null,
        ): LoginShellCommandError {
          const cause = error instanceof Error ? error : new Error(String(error))
          return new LoginShellCommandError(
            'cleanup',
            `${options.label} process group cleanup failed: ${cause.message}`,
            {
              exitCode,
              signal,
              stderr: Buffer.concat(stderrChunks),
              cleanupCode: (cause as NodeJS.ErrnoException).code,
              originalKind: outputError?.kind === 'cleanup' ? undefined : outputError?.kind,
            },
          )
        }
      }),
  )
}

function required(source: NodeJS.ProcessEnv, key: string): string {
  const value = source[key]
  if (!value) throw new Error(`login environment requires ${key}`)
  return value
}

function requiredCaseInsensitive(source: NodeJS.ProcessEnv, key: string): string {
  const value = readCaseInsensitive(source, key)
  if (!value) throw new Error(`login environment requires ${key}`)
  return value
}

function readCaseInsensitive(source: NodeJS.ProcessEnv, key: string): string | undefined {
  const sourceKey = Object.keys(source).find(
    (candidate) => candidate.toLowerCase() === key.toLowerCase(),
  )
  return sourceKey === undefined ? undefined : source[sourceKey]
}

function copyCaseInsensitiveIfPresent(
  source: NodeJS.ProcessEnv,
  target: Record<string, string>,
  key: string,
): void {
  const value = readCaseInsensitive(source, key)
  if (value !== undefined) target[key] = value
}

function copyIfPresent(
  source: NodeJS.ProcessEnv,
  target: Record<string, string>,
  key: string,
): void {
  const value = source[key]
  if (value !== undefined) target[key] = value
}
