/**
 * 设备 Git 访问凭据（SSH 密钥）。
 *
 * 产品只做三件事：看/生成这把密钥、把 host 的主机键补进 known_hosts、把真实失败原因带给用户。
 * 私钥不离开本机、不落 Server、不进日志。
 */
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveHomeDir } from './gitea-configure'
import { runLoginShellCommand } from './login-shell'

const KEYGEN_TIMEOUT_MS = 20_000
const SSH_KEY_COMMENT = 'beecodeai'

/**
 * 生成密钥的已知失败：message 是给用户看的、可行动的一句话，handler 要原样透传。
 * 未知失败仍走泛化文案，避免把内部错误（含路径）抖给用户。
 */
export class GitKeyError extends Error {
  constructor(
    readonly code: 'passphrase' | 'unreadable',
    message: string,
  ) {
    super(message)
    this.name = 'GitKeyError'
  }
}

export interface GitKeyStatus {
  exists: boolean
  publicKey?: string
  fingerprint?: string
}

/** ~/.ssh 目录；HOME 解析口径与 Gitea 身份、git 登录环境一致。 */
export function sshDir(environment: Readonly<Record<string, string>>): string | null {
  const home = resolveHomeDir(environment)
  return home ? join(home, '.ssh') : null
}

export function privateKeyPath(environment: Readonly<Record<string, string>>): string | null {
  const dir = sshDir(environment)
  return dir ? join(dir, 'id_ed25519') : null
}

/** 读现有公钥；密钥不存在时 exists=false。 */
export async function readGitKey(
  environment: Readonly<Record<string, string>>,
): Promise<GitKeyStatus> {
  const keyPath = privateKeyPath(environment)
  if (!keyPath || !existsSync(keyPath)) return { exists: false }
  const pubPath = `${keyPath}.pub`
  let publicKey = ''
  try {
    publicKey = (await readFile(pubPath, 'utf8')).trim()
  } catch {
    // 私钥在、.pub 被删过：从私钥派生，避免界面停在「未生成」而又生成不了。
    publicKey = (await derivePublicKey(keyPath)).publicKey
  }
  if (!publicKey) return { exists: true }
  return { exists: true, publicKey, fingerprint: publicKeyFingerprint(publicKey) }
}

type DeriveFailure = 'passphrase' | 'corrupt' | 'unknown'

interface DerivedPublicKey {
  publicKey: string
  /** publicKey 为空时的原因：有口令 / 私钥损坏 / 其它。 */
  failure?: DeriveFailure
}

/**
 * 从私钥派生公钥（.pub 丢失时的兜底）。
 *
 * daemon 没有 TTY，有口令的私钥在这里一定会失败——但那把密钥仍可能是用户
 * 自己 git 在用的好密钥，不能当成「损坏」处理（挪走会让用户的 git 立刻失效）。
 * 因此把失败原因带出来，由调用方决定「不动」还是「重生成」。
 */
async function derivePublicKey(keyPath: string): Promise<DerivedPublicKey> {
  try {
    // captureStdout + captureStderr 时返回 { stdout, stderr }，否则返回 Buffer。
    const result = (await runLoginShellCommand({
      cwd: dirname(keyPath),
      command: `ssh-keygen -y -f "${keyPath}"`,
      timeoutMs: KEYGEN_TIMEOUT_MS,
      captureStdout: true,
      captureStderr: true,
      label: 'ssh-keygen -y',
    })) as Buffer | { stdout: Buffer }
    const out = Buffer.isBuffer(result) ? result : result.stdout
    return { publicKey: out.toString('utf8').trim() }
  } catch (error) {
    return { publicKey: '', failure: classifyDeriveFailure(error) }
  }
}

/** 只按 ssh-keygen 的 stderr 区分：口令密钥是可用的，损坏的才该重生成。 */
export function classifyDeriveFailure(error: unknown): DeriveFailure {
  const details = (error as { details?: { stderr?: Buffer } }).details
  const stderr = details?.stderr?.toString('utf8') ?? ''
  if (/incorrect passphrase|passphrase/i.test(stderr)) return 'passphrase'
  if (/error in libcrypto|invalid format|not a .*key/i.test(stderr)) return 'corrupt'
  return 'unknown'
}

/**
 * OpenSSH 的 SHA256 指纹：对公钥 base64 的 blob 取 sha256，再 base64（去掉填充）。
 * 纯计算，不启子进程，也没有临时文件。
 */
export function publicKeyFingerprint(publicKey: string): string | undefined {
  const blob = publicKey.trim().split(/\s+/)[1]
  if (!blob) return undefined
  try {
    const digest = createHash('sha256').update(Buffer.from(blob, 'base64')).digest('base64')
    return `SHA256:${digest.replace(/=+$/, '')}`
  } catch {
    return undefined
  }
}

/**
 * 生成设备密钥。已存在则直接返回现有公钥，绝不覆盖——覆盖会让已配置到平台的公钥失效。
 * ed25519、无口令：daemon 的 clone 没有 TTY，口令密钥用不了。
 */
export async function ensureGitKey(
  environment: Readonly<Record<string, string>>,
): Promise<GitKeyStatus> {
  const existing = await readGitKey(environment)
  // 有私钥且能读出公钥：复用，绝不覆盖（覆盖会让已配到平台的公钥失效）。
  if (existing.exists && existing.publicKey) return existing

  const keyPath = privateKeyPath(environment)
  const dir = sshDir(environment)
  if (!keyPath || !dir) throw new Error('无法解析本机 HOME，不能生成 SSH 密钥')
  await mkdir(dir, { recursive: true })

  // 注释只是给人看的标签；登录环境里可能没有 HOSTNAME，回退到 OS 主机名。
  if (existing.exists) {
    // 有口令的私钥在 daemon 里用不了，但用户自己的 git 可能正在用：不碰文件，明确报错。
    const derived = await derivePublicKey(keyPath)
    if (derived.failure === 'passphrase') {
      throw new GitKeyError(
        'passphrase',
        '这把 SSH 密钥有口令，后台无法使用；请换成一把无口令的密钥',
      )
    }
    if (derived.failure !== 'corrupt') {
      throw new GitKeyError('unreadable', '无法读取这台电脑的 SSH 公钥；请检查 ~/.ssh 下的密钥文件')
    }
    // 确认损坏：这把钥匙已经用不了，备份后重生成，否则界面会卡在
    // 「未生成 → 点生成 → 仍未生成」的死循环里。
    const stamp = Date.now()
    await rename(keyPath, `${keyPath}.bak-${stamp}`).catch(() => undefined)
    await rename(`${keyPath}.pub`, `${keyPath}.pub.bak-${stamp}`).catch(() => undefined)
    console.warn('[git-key] existing key is corrupt; backed up and regenerated')
  }

  const host = environment.COMPUTERNAME || environment.HOSTNAME || hostname() || 'device'
  await runLoginShellCommand({
    cwd: dir,
    // -N '' 是空口令；Windows 走 cmd，因此用双引号并把空串写成 ""。
    command: `ssh-keygen -t ed25519 -N "" -C "${SSH_KEY_COMMENT}@${host}" -f "${keyPath}"`,
    timeoutMs: KEYGEN_TIMEOUT_MS,
    label: 'ssh-keygen -t ed25519',
  })
  return await readGitKey(environment)
}
