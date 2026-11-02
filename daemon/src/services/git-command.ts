import {
  getRepoLoginEnvironment,
  LoginShellCommandError,
  runLoginShellProcess,
} from './login-shell'

const GIT_MAX_OUTPUT_BYTES = 50 * 1024 * 1024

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
    const resolvedEnv = loginEnv ? withSshHostKeyAcceptance(loginEnv) : undefined
    const result = await runLoginShellProcess({
      cwd: options.cwd,
      executable: 'git',
      args,
      timeoutMs: options.timeoutMs,
      maxOutputBytes: GIT_MAX_OUTPUT_BYTES,
      captureStdout,
      // Git 的失败原因只在 stderr（Host key verification failed 等）。不捕获就只剩
      // "exit code 128"，首提示词与会话消息就没法把原因带给用户。
      captureStderr: true,
      // 与 stdout 同一上限：git 的进度/错误输出不该无界进内存。
      maxStderrBytes: GIT_MAX_OUTPUT_BYTES,
      env: options.env,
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
export function withFailureReason(error: unknown): unknown {
  if (!(error instanceof LoginShellCommandError)) return error
  const reason = firstStderrLine(error.stderr)
  if (!reason) return error
  const message = `${error.message}: ${redactCredentials(reason)}`.slice(0, MAX_REASON_CHARS + 120)
  return new LoginShellCommandError(error.kind, message, error.details)
}

/** git/ssh 的诊断行；其余 stderr 是进度噪音（"正克隆到 …"、"Receiving objects"）。 */
const DIAGNOSTIC_LINE =
  /(fatal:|error:|ssh:|Permission denied|Host key verification failed|Could not resolve|Authentication failed|Repository not found)/i

function firstStderrLine(stderr: Buffer | undefined): string | null {
  if (!stderr) return null
  const lines = stderr
    .toString('utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  if (lines.length === 0) return null
  // 优先诊断行：进度行里带着宿主机绝对路径，既没用也不该进消息。
  const diagnostic = lines.find((line) => DIAGNOSTIC_LINE.test(line))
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
 */
export function withSshHostKeyAcceptance(
  env: Readonly<Record<string, string>>,
): Record<string, string> {
  const option = '-o StrictHostKeyChecking=accept-new'
  const existing = env.GIT_SSH_COMMAND?.trim()
  return { ...env, GIT_SSH_COMMAND: existing ? `${existing} ${option}` : `ssh ${option}` }
}
