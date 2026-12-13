import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { getBeecodeaiDir } from '../env-config'
import { resolveHomeDir } from './home-dir'
import { buildForeignCommandInvocation, getLoginEnvironment } from './login-shell'

const execFileAsync = promisify(execFile)

/** 与 Gitea 配置流程一致的单条 git 命令上限。 */
export const GIT_COMMAND_TIMEOUT_MS = 20_000

export interface GitCommitIdentity {
  name?: string | null
  email?: string | null
}

export interface GitIdentityOptions {
  environment?: Readonly<Record<string, string>>
  cwd?: string
  timeoutMs?: number
}

export interface EnsureGlobalGitIdentityResult {
  wroteName: boolean
  wroteEmail: boolean
}

async function runGit(
  args: string[],
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  const invocation = buildForeignCommandInvocation(process.platform, 'git', args, env)
  return (await execFileAsync(invocation.executable, invocation.args, {
    env,
    cwd,
    timeout: timeoutMs > 0 ? timeoutMs : 1,
    maxBuffer: 8 * 1024 * 1024,
    encoding: 'utf8',
  })) as unknown as { stdout: string; stderr: string }
}

/**
 * 读全局 git 配置项。
 *
 * 只有「键不存在」（exit 1）返回 null；权限/损坏等其它错误上抛，由调用方决定是否降级。
 * 与 Gitea 配置流程共用，避免两套「只补缺失」的读取语义。
 */
export async function readGlobalGitConfig(
  key: string,
  env: Readonly<Record<string, string>>,
  cwd: string,
  timeoutMs = GIT_COMMAND_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const { stdout } = await runGit(['config', '--global', '--get', key], env, cwd, timeoutMs)
    const value = stdout.trim()
    return value.length > 0 ? value : null
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return null
    throw error
  }
}

/**
 * 只补缺失地写入全局 git 提交身份。
 *
 * 两项都已存在时一个字节都不写；缺哪项补哪项，不覆盖用户已有值。
 * 不吞错：由调用方决定失败是否阻断（会话启动路径只记日志）。
 */
export async function ensureGlobalGitIdentity(
  identity: GitCommitIdentity,
  options: GitIdentityOptions = {},
): Promise<EnsureGlobalGitIdentityResult> {
  if (!identity.name || !identity.email) return { wroteName: false, wroteEmail: false }
  const env = options.environment ?? (await getLoginEnvironment(getBeecodeaiDir()))
  const cwd = options.cwd ?? getBeecodeaiDir()
  if (!resolveHomeDir(env)) throw new Error('无法解析本机 HOME')
  const timeoutMs = options.timeoutMs ?? GIT_COMMAND_TIMEOUT_MS

  const currentName = await readGlobalGitConfig('user.name', env, cwd, timeoutMs)
  const currentEmail = await readGlobalGitConfig('user.email', env, cwd, timeoutMs)
  let wroteName = false
  let wroteEmail = false
  if (!currentName) {
    await runGit(['config', '--global', 'user.name', identity.name], env, cwd, timeoutMs)
    wroteName = true
  }
  if (!currentEmail) {
    await runGit(['config', '--global', 'user.email', identity.email], env, cwd, timeoutMs)
    wroteEmail = true
  }
  return { wroteName, wroteEmail }
}

/**
 * 会话启动时补齐设备 owner 的全局 git 提交身份。
 *
 * 身份来自 Server 的执行上下文（旧 Server 不下发时保持 no-op）。失败只记日志、
 * 不阻断会话：提交时 git 会给出原始错误，补齐失败不应把整个会话拖垮。
 */
export async function ensureDeviceGitIdentity(
  identity: GitCommitIdentity,
  options: GitIdentityOptions = {},
): Promise<void> {
  if (!identity.name || !identity.email) return
  try {
    await ensureGlobalGitIdentity(identity, options)
  } catch (error) {
    const code = (error as { code?: unknown }).code
    const reason =
      typeof code === 'string' || typeof code === 'number' ? String(code) : 'unknown error'
    // 不打印 error.message：execFile 的错误消息会带上命令行参数（含 email）。
    console.warn(`[git-identity] 补齐设备 git 提交身份失败（${reason}）`)
  }
}
