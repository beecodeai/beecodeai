import {
  getRepoLoginEnvironment,
  LoginShellCommandError,
  runLoginShellProcess,
} from './login-shell'

const GIT_MAX_OUTPUT_BYTES = 50 * 1024 * 1024

/**
 * daemon 的 git 没有 TTY：凭据缺失时必须立刻失败，不能拉起凭据窗口干等。
 *
 * 实测缺凭据时 `credential.helper` 会弹「Select a credential helper」等人选择，没人回答
 * 就一直挂到 clone 超时（180s），用户只看到「会话无法就绪」。SSH 侧已经用
 * StrictHostKeyChecking=accept-new 做过同样的非交互处理，HTTPS 这半不能漏。
 */
const GIT_NON_INTERACTIVE_ENV = {
  GIT_TERMINAL_PROMPT: '0',
  GCM_INTERACTIVE: 'never',
  // 空值等价于「没有 askpass」：git 会继续退到 core.askpass（已被 -c 清空）再到终端
  // （已被 GIT_TERMINAL_PROMPT=0 关掉），于是立刻失败而不是拉起 GUI 干等。
  GIT_ASKPASS: '',
} as const

/**
 * 把 git 所有「可能等人」的入口关掉，只让 git 用 `~/.netrc`（产品模型就是它）。
 *
 * 这不是某一个助手的问题，是「git 会等交互输入」的整类问题，逐个堵：
 * - `credential.helper=`：清空助手列表。Git for Windows 的 `helper-selector` 在**助手层**
 *   弹 GUI，`GIT_TERMINAL_PROMPT` / `GCM_INTERACTIVE` 都管不到它；实测只关那两个时
 *   clone 仍挂满 120 秒且 stderr 为空。
 * - `core.askPass=`：助手清空后 git 会转向 askpass 程序。实测把 `core.askpass` 指向一个
 *   会等待的脚本，git 真的去调用它（`unable to read askpass response`）——如果那是
 *   GCM / git-gui 的 askpass，就是同一个挂死。清空后 git 退回终端提示，而终端提示已被
 *   `GIT_TERMINAL_PROMPT=0` 关掉，于是秒级失败并产生 stderr。
 * - `core.editor=true`：daemon 现在只跑 clone/fetch/reset/clean 这类不启编辑器的命令，
 *   这条是给将来可能加的 commit/tag 兜底——失败比挂住好。
 */
const GIT_NON_INTERACTIVE_ARGS = [
  '-c',
  'credential.helper=',
  '-c',
  'core.askPass=',
  '-c',
  'core.editor=true',
] as const

interface GitCommandOptions {
  cwd: string
  timeoutMs: number
  repoId?: number
  env?: NodeJS.ProcessEnv
}

/** Run daemon-managed Git operations in the same user login environment as an interactive shell. */
export async function runGitCommand(args: string[], options: GitCommandOptions): Promise<void> {
  await executeGitCommand(args, options, false)
}

/** Read machine-consumable Git stdout without login profile output contaminating it. */
export async function readGitCommand(args: string[], options: GitCommandOptions): Promise<string> {
  return executeGitCommand(args, options, true)
}

async function executeGitCommand(
  args: string[],
  options: GitCommandOptions,
  captureStdout: boolean,
): Promise<string> {
  try {
    const loginEnv =
      options.repoId === undefined
        ? undefined
        : await getRepoLoginEnvironment(options.repoId, options.cwd)
    const resolvedEnv = loginEnv
      ? withGitNonInteractive(withSshHostKeyAcceptance(loginEnv))
      : undefined
    const result = await runLoginShellProcess({
      cwd: options.cwd,
      executable: 'git',
      args: [...GIT_NON_INTERACTIVE_ARGS, ...args],
      timeoutMs: options.timeoutMs,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
      captureStdout,
      // Git 的失败原因只在 stderr（Host key verification failed 等）。不捕获就只剩
      // "exit code 128"，首提示词与会话消息就没法把原因带给用户。
      captureStderr: true,
      // 与 stdout 同一上限：git 的进度/错误输出不该无界进内存。
      maxStderrBytes: GIT_MAX_OUTPUT_BYTES,
      env: options.env ? withGitNonInteractive(options.env) : undefined,
      resolvedEnv,
      label: `git ${args[0] ?? 'command'}`,
    })
    return (Buffer.isBuffer(result) ? result : result.stdout).toString('utf8')
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message.endsWith('exit code 127') ||
        error.message.includes('Executable not found in $PATH') ||
        error.message.includes('spawn git ENOENT'))
    ) {
      throw new Error('git was not found in the user login PATH', { cause: error })
    }
    throw withFailureReason(error)
  }
}
const MAX_REASON_CHARS = 200

/**
 * Git 的失败原因在 stderr 的诊断行（Host key verification failed / Permission denied…），
 * 原始错误只有 "exit code 128"。把这个原因带进 message：首提示词与会话消息都靠它说明
 * 失败原因，否则用户只能去翻 daemon 日志。
 *
 * 脱敏：URL 里的 userinfo（https://token@host）替换为 ***，避免把凭据写进消息与日志。
 */
/** 失败时给用户的一句通用提示：不判断原因，也不指向具体产品的配置入口。 */
export const GIT_FAILURE_HINT = '请检查这台电脑访问该代码库的凭据与网络连接后重试'

export function withFailureReason(error: unknown): unknown {
  if (!(error instanceof LoginShellCommandError)) return error
  const reason = firstStderrLine(error.stderr)
  if (!reason) return error
  // 原始错误直接给用户：401 之类在协议层分不清「没凭据」和「凭据不对」，
  // 我们任何一句断言都可能误导，所以只把看到的东西原样带出来。
  // 脱敏只处理 URL 里的 userinfo，其余保持 git 原文。
  const detail = redactCredentials(reason)
  const message = `${error.message}: ${detail}。${GIT_FAILURE_HINT}`.slice(
    0,
    MAX_REASON_CHARS + 160,
  )
  return new LoginShellCommandError(error.kind, message, error.details)
}

/** git/ssh 的诊断行；其余 stderr 是进度噪音（"正克隆到 …"、"Receiving objects"）。 */
const DIAGNOSTIC_LINE =
  /(fatal:|error:|ssh:|Permission denied|Host key verification failed|Could not resolve|Authentication failed|Repository not found)/i

/**
 * 凭据助手的噪音行：形态合法（fatal:）但没有信息量，排在真正原因前面。
 * 实测 Windows：`fatal: Unable to persist credentials with the 'wincredman' credential store.`
 */
const CREDENTIAL_HELPER_NOISE = /Unable to persist credentials|credential store/i

function firstStderrLine(stderr: Buffer | undefined): string | null {
  if (!stderr) return null
  const lines = stderr
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  // 优先诊断行：进度行里带着宿主机绝对路径，既没用也不该进消息。
  // 跳过凭据助手的噪音行，否则用户看到的是一句和失败无关的「无法持久化凭据」。
  const diagnostic = lines.find(
    (line) => DIAGNOSTIC_LINE.test(line) && !CREDENTIAL_HELPER_NOISE.test(line),
  )
  return (diagnostic ?? lines[lines.length - 1] ?? '').slice(0, MAX_REASON_CHARS)
}

/** 只处理 URL 里的 userinfo；其它位置不动，保持错误原文可读。 */
export function redactCredentials(text: string): string {
  return text.replace(/(\/\/)[^/@\s]+@/g, '$1***@')
}

/** 从 "git clone failed with exit code 128: Host key verification failed." 取出原因。 */
export function cloneFailureReason(message: string): string {
  const match = /failed with (?:exit code \d+|signal \S+): (.+)$/s.exec(message)
  return (match?.[1] ?? message).trim()
}
/**
 * 首次连接自动记住主机键（TOFU），之后固定；对方换键仍按 ssh 默认硬失败。
 *
 * daemon 的 clone 没有 TTY，无法像人一样回答 "Are you sure you want to continue connecting"，
 * 没有这一步所有 SSH 私有库都会直接失败在 "Host key verification failed"。用 OpenSSH 官方
 * 的 accept-new 交给 ssh 自己写 known_hosts，不自己扫键、拼字符串、写文件。
 *
 * 用户登录环境已有 GIT_SSH_COMMAND（如自建 ProxyCommand）时追加参数，不覆盖。
 *
 * Android 例外：App 注入的 GIT_SSH 包装脚本钉住了 known_hosts 与私钥落点，是这套运行时里
 * 唯一能用的 ssh 路径。git 让 GIT_SSH_COMMAND 优先于 GIT_SSH，而命令要由 shell 解释——
 * Termux 的 git 编译期把 shell 路径写死成 Termux 私有路径，App 里不存在，带参数的 command
 * 必然 "cannot exec"。所以 Android 上已有 GIT_SSH 时不再设置 command，继承来的也删掉。
 * 非 Android 保持原逻辑：那里的 GIT_SSH 可能是用户自己的程序，headless clone 仍要带参数。
 */
export function withSshHostKeyAcceptance(
  env: Readonly<Record<string, string>>,
  platform: NodeJS.Platform = process.platform,
): Record<string, string> {
  if (platform === 'android' && env.GIT_SSH?.trim()) {
    const next = { ...env }
    delete next.GIT_SSH_COMMAND
    return next
  }
  // accept-new：主机键 TOFU，避免 "Are you sure you want to continue connecting"。
  // BatchMode=yes：禁止 ssh 自己索要口令/密码——没有 TTY 时它会等 askpass 或终端，
  // 与凭据助手是同一类挂死（有 agent 且无需口令时不受影响）。
  const option = '-o StrictHostKeyChecking=accept-new -o BatchMode=yes'
  const existing = env.GIT_SSH_COMMAND?.trim()
  return { ...env, GIT_SSH_COMMAND: existing ? `${existing} ${option}` : `ssh ${option}` }
}

/** 给 git 的非交互开关：缺凭据立刻失败，不留任何等人输入的窗口。 */
export function withGitNonInteractive<T extends Record<string, string | undefined>>(
  env: T,
): T & typeof GIT_NON_INTERACTIVE_ENV {
  return { ...env, ...GIT_NON_INTERACTIVE_ENV }
}
