import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { getBeecodeaiDir } from '../../env-config'
import { buildExternalProductSpawnInvocation } from '../external-product'
import { resolveAntigravityCliContext, runAntigravityCommand } from './cli'

export type AntigravityAuthStatus = 'pending' | 'succeeded' | 'failed' | 'expired' | 'cancelled'

export interface AntigravityAuthStartResult {
  attemptId: string
  url: string
  /** 界面可用它做超时提示；到点服务端也会主动结束并回收进程。 */
  expiresAt: number
}

export interface AntigravityAuthSubmitResult {
  status: Exclude<AntigravityAuthStatus, 'pending'>
  error?: string
  errorDetail?: string
}

interface AuthAttempt {
  attemptId: string
  proc: ChildProcess
  expiresAt: number
  status: AntigravityAuthStatus
  stdout: string
  stderr: string
  error?: string
  errorDetail?: string
  exitPromise: Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>
  expiryTimer?: ReturnType<typeof setTimeout>
  cleanupTimer?: ReturnType<typeof setTimeout>
  urlReady: Promise<string>
  resolveUrl(url: string): void
  rejectUrl(error: unknown): void
}

// agy login --no-browser 自己在等待授权码 5 分钟后退出（stderr: login timed out after 5m0s）；
// 服务端安全网与其对齐，避免 UI 以为链接还能用。
const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const AUTH_URL_TIMEOUT_MS = 20_000
const AUTH_SUBMIT_TIMEOUT_MS = 90_000
const TERMINAL_RETENTION_MS = 60 * 1000
const MAX_CAPTURE_BYTES = 64 * 1024

function appendCapped(current: string, chunk: Buffer): string {
  const next = current + chunk.toString('utf8')
  return next.length > MAX_CAPTURE_BYTES ? next.slice(next.length - MAX_CAPTURE_BYTES) : next
}

function stripAnsi(value: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal color escapes
  return value.replace(/\u001b\[[0-9;]*[A-Za-z]/gu, '')
}

function errorText(attempt: AuthAttempt): string {
  const text = stripAnsi(`${attempt.stderr}\n${attempt.stdout}`).trim()
  if (!text) return 'Google 账号登录失败'
  return text.length > 2_000 ? `${text.slice(0, 2_000)}…（已截断）` : text
}

function killProcess(proc: ChildProcess): void {
  if (proc.exitCode !== null || proc.signalCode !== null) return
  proc.kill('SIGTERM')
  setTimeout(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL')
  }, 1_000).unref()
}

/**
 * Google Antigravity 自助登录：`agy login --no-browser` 打印授权 URL，用户粘贴授权码后写入 stdin。
 * 一次只保留一个进行中的 attempt；进程有界超时并显式回收。
 */
export class AntigravityAuthManager {
  readonly #attempts = new Map<string, AuthAttempt>()
  #activeAttemptId: string | undefined

  async start(attemptId: string): Promise<AntigravityAuthStartResult> {
    if (this.#attempts.has(attemptId)) throw new Error('登录请求 ID 已存在')
    if (this.#activeAttemptId) this.cancel(this.#activeAttemptId)

    const context = await resolveAntigravityCliContext()
    if (!context) throw new Error('Google Antigravity 未安装或无法启动')
    const invocation = buildExternalProductSpawnInvocation(
      process.platform,
      context.executable,
      ['login', '--no-browser'],
      context.env,
    )
    const proc = spawn(invocation.executable, invocation.args, {
      env: context.env,
      cwd: getBeecodeaiDir(),
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let resolveUrl!: (url: string) => void
    let rejectUrl!: (error: unknown) => void
    const urlReady = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })
    void urlReady.catch(() => undefined)

    let resolveExit!: (value: { exitCode: number | null; signal: NodeJS.Signals | null }) => void
    const exitPromise = new Promise<{ exitCode: number | null; signal: NodeJS.Signals | null }>(
      (resolve) => {
        resolveExit = resolve
      },
    )
    const attempt: AuthAttempt = {
      attemptId,
      proc,
      expiresAt: Date.now() + AUTH_TIMEOUT_MS,
      status: 'pending',
      stdout: '',
      stderr: '',
      exitPromise,
      urlReady,
      resolveUrl,
      rejectUrl,
    }
    this.#attempts.set(attemptId, attempt)
    this.#activeAttemptId = attemptId

    proc.stdout?.on('data', (chunk: Buffer) => {
      attempt.stdout = appendCapped(attempt.stdout, chunk)
      const match = stripAnsi(attempt.stdout).match(/https:\/\/accounts\.google\.com\/\S+/u)
      if (match) attempt.resolveUrl(match[0])
    })
    proc.stderr?.on('data', (chunk: Buffer) => {
      attempt.stderr = appendCapped(attempt.stderr, chunk)
    })
    proc.once('error', (error) => {
      if (attempt.status === 'pending') {
        attempt.status = 'failed'
        attempt.error = error.message
        attempt.rejectUrl(error)
      }
      resolveExit({ exitCode: null, signal: null })
    })
    proc.once('exit', (exitCode, signal) => {
      if (attempt.status === 'pending') {
        attempt.status = 'failed'
        attempt.error = errorText(attempt)
        attempt.rejectUrl(new Error(attempt.error))
      }
      resolveExit({ exitCode, signal })
    })

    const urlTimer = setTimeout(() => {
      attempt.rejectUrl(new Error('等待 Google 授权链接超时'))
    }, AUTH_URL_TIMEOUT_MS)
    try {
      const url = await urlReady
      clearTimeout(urlTimer)
      attempt.expiryTimer = setTimeout(() => {
        if (attempt.status !== 'pending') return
        attempt.status = 'expired'
        attempt.error = '登录已超时，请重新发起'
        killProcess(proc)
      }, AUTH_TIMEOUT_MS)
      return { attemptId, url, expiresAt: attempt.expiresAt }
    } catch (error) {
      clearTimeout(urlTimer)
      if (attempt.status === 'pending') attempt.status = 'failed'
      attempt.error ??= error instanceof Error ? error.message : String(error)
      killProcess(proc)
      this.#scheduleCleanup(attempt)
      throw error instanceof Error ? error : new Error(String(error))
    }
  }

  async submitCode(attemptId: string, rawCode: string): Promise<AntigravityAuthSubmitResult> {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) throw new Error('登录已结束或已过期，请重新发起')
    if (attempt.status !== 'pending')
      return {
        status: attempt.status,
        ...(attempt.error ? { error: attempt.error } : {}),
        ...(attempt.errorDetail ? { errorDetail: attempt.errorDetail } : {}),
      }
    const code = rawCode.trim()
    if (!code) throw new Error('授权码不能为空')
    if (!attempt.proc.stdin) throw new Error('登录进程 stdin 不可写')
    attempt.proc.stdin.write(`${code}\n`)

    const result = await Promise.race([
      attempt.exitPromise,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), AUTH_SUBMIT_TIMEOUT_MS)),
    ])
    if (result === null) {
      if (attempt.status === 'pending') {
        attempt.status = 'failed'
        attempt.error = '登录超时，请重试'
      }
      killProcess(attempt.proc)
      this.#scheduleCleanup(attempt)
      return { status: 'failed', error: attempt.error ?? '登录超时，请重试' }
    }
    const finalStatus = attempt.status as AntigravityAuthStatus
    if (finalStatus === 'cancelled') return { status: 'cancelled' }
    if (finalStatus === 'expired')
      return { status: 'expired', error: attempt.error ?? '登录已超时，请重新发起' }
    if (result.exitCode === 0) {
      attempt.status = 'succeeded'
      this.#scheduleCleanup(attempt)
      return { status: 'succeeded' }
    }
    attempt.status = 'failed'
    attempt.error = errorText(attempt)
    this.#scheduleCleanup(attempt)
    return { status: 'failed', error: attempt.error, errorDetail: attempt.error }
  }

  cancel(attemptId: string): boolean {
    const attempt = this.#attempts.get(attemptId)
    if (attempt?.status !== 'pending') return false
    attempt.status = 'cancelled'
    killProcess(attempt.proc)
    this.#scheduleCleanup(attempt)
    return true
  }

  async logout(): Promise<boolean> {
    const context = await resolveAntigravityCliContext()
    if (!context) throw new Error('Google Antigravity 未安装或无法启动')
    const result = await runAntigravityCommand(context.executable, ['logout'], context.env, 20_000)
    if (result.exitCode === 0) return true
    const output = stripAnsi(`${result.stderr}\n${result.stdout}`)
    // 已经未登录：产品语义上没有会话，算退出成功。
    return /not signed in/iu.test(output)
  }

  #scheduleCleanup(attempt: AuthAttempt): void {
    if (attempt.cleanupTimer) return
    if (attempt.expiryTimer) clearTimeout(attempt.expiryTimer)
    attempt.cleanupTimer = setTimeout(() => {
      if (this.#attempts.get(attempt.attemptId) === attempt)
        this.#attempts.delete(attempt.attemptId)
      if (this.#activeAttemptId === attempt.attemptId) this.#activeAttemptId = undefined
    }, TERMINAL_RETENTION_MS)
    attempt.cleanupTimer.unref?.()
  }
}

let instance: AntigravityAuthManager | undefined

export function getAntigravityAuthManager(): AntigravityAuthManager {
  instance ??= new AntigravityAuthManager()
  return instance
}

export function setAntigravityAuthManager(manager: AntigravityAuthManager | undefined): void {
  instance = manager
}
