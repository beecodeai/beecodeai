import { join } from 'node:path'
import type { AuthEnvironment, AuthenticateOptions, LogoutOptions } from '@tencent-ai/agent-sdk'
import { getBeecodeaiDir } from '../../env-config'
import { createCodeBuddySdkLaunch, resolveCodeBuddyIdentity } from './context'

export type CodeBuddyAuthEnvironment = Extract<AuthEnvironment, 'internal' | 'external'>
export type CodeBuddyAuthStatus = 'pending' | 'succeeded' | 'failed' | 'expired'

export interface CodeBuddyAuthStartResult {
  attemptId: string
  authUrl: string
  expiresAt: number
}

export interface CodeBuddyAuthStatusResult {
  status: CodeBuddyAuthStatus
  error?: string
}

interface AuthAttempt {
  controller: AbortController
  rejectUrl: (error: unknown) => void
  expiresAt: number
  status: CodeBuddyAuthStatus
  error?: string
  cleanupTimer?: ReturnType<typeof setTimeout>
}

interface CodeBuddyAuthSdk {
  authenticate(options: AuthenticateOptions): Promise<unknown>
  logout(options: LogoutOptions): Promise<void>
}

const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const LOGOUT_TIMEOUT_MS = 15 * 1000
const TERMINAL_RETENTION_MS = 60 * 1000

export class CodeBuddyAuthManager {
  readonly #attempts = new Map<string, AuthAttempt>()
  #activeAttemptId: string | undefined

  constructor(
    private readonly loadSdk: () => Promise<CodeBuddyAuthSdk> = async () => {
      const sdk = await import('@tencent-ai/agent-sdk')
      return {
        authenticate: sdk.unstable_v2_authenticate,
        logout: sdk.unstable_v2_logout,
      }
    },
  ) {}

  async start(
    attemptId: string,
    environment: CodeBuddyAuthEnvironment,
  ): Promise<CodeBuddyAuthStartResult> {
    if (this.#attempts.has(attemptId)) throw new Error('CodeBuddy 登录请求 ID 已存在')
    if (this.#activeAttemptId) this.cancel(this.#activeAttemptId)

    const controller = new AbortController()
    const expiresAt = Date.now() + AUTH_TIMEOUT_MS
    let resolveUrl!: (url: string) => void
    let rejectUrl!: (error: unknown) => void
    let urlPublished = false
    const urlReady = new Promise<string>((resolve, reject) => {
      resolveUrl = resolve
      rejectUrl = reject
    })
    void urlReady.catch(() => undefined)
    const attempt: AuthAttempt = {
      controller,
      rejectUrl,
      expiresAt,
      status: 'pending',
    }
    this.#attempts.set(attemptId, attempt)
    this.#activeAttemptId = attemptId

    try {
      const identity = await resolveCodeBuddyIdentity()
      if (this.#attempts.get(attemptId) !== attempt) throw new Error('CodeBuddy 登录已取消')
      if (!identity) throw new Error('CodeBuddy 未安装或无法启动')

      const launch = createCodeBuddySdkLaunch(
        identity,
        join(getBeecodeaiDir(), 'codebuddy-executables', `auth-${attemptId}`),
      )
      const sdk = await this.loadSdk()
      if (this.#attempts.get(attemptId) !== attempt) throw new Error('CodeBuddy 登录已取消')
      const common = {
        environment,
        pathToCodebuddyCode: launch.path,
        ...(launch.executable ? { executable: launch.executable } : {}),
        env: identity.environment,
      }

      void (async () => {
        await sdk.logout({ ...common, timeout: LOGOUT_TIMEOUT_MS, signal: controller.signal })
        if (this.#attempts.get(attemptId) !== attempt) return
        await sdk.authenticate({
          ...common,
          timeout: AUTH_TIMEOUT_MS,
          signal: controller.signal,
          onAuthUrl: ({ authUrl }) => {
            if (this.#attempts.get(attemptId) !== attempt) return
            urlPublished = true
            resolveUrl(authUrl)
          },
        })
      })().then(
        () => {
          if (!urlPublished) rejectUrl(new Error('CodeBuddy 未生成登录链接'))
          this.#settle(attemptId, 'succeeded')
        },
        (error) => {
          const type = readAuthenticationErrorType(error)
          if (type === 'cancelled') return
          const status = type === 'timeout' ? 'expired' : 'failed'
          const message = readAuthenticationErrorMessage(error)
          rejectUrl(error)
          this.#settle(attemptId, status, message)
        },
      )

      const authUrl = await urlReady
      return { attemptId, authUrl, expiresAt }
    } catch (error) {
      this.#delete(attemptId)
      throw error
    }
  }

  status(attemptId: string): CodeBuddyAuthStatusResult | undefined {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) return undefined
    return {
      status: attempt.status,
      ...(attempt.error ? { error: attempt.error } : {}),
    }
  }

  cancel(attemptId: string): boolean {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) return false
    attempt.controller.abort()
    attempt.rejectUrl(new Error('CodeBuddy 登录已取消'))
    this.#delete(attemptId)
    return true
  }

  #settle(attemptId: string, status: CodeBuddyAuthStatus, error?: string): void {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) return
    attempt.status = status
    attempt.error = error
    if (this.#activeAttemptId === attemptId) this.#activeAttemptId = undefined
    attempt.cleanupTimer = setTimeout(() => this.#delete(attemptId), TERMINAL_RETENTION_MS)
    attempt.cleanupTimer.unref?.()
  }

  #delete(attemptId: string): void {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) return
    if (attempt.cleanupTimer) clearTimeout(attempt.cleanupTimer)
    this.#attempts.delete(attemptId)
    if (this.#activeAttemptId === attemptId) this.#activeAttemptId = undefined
  }
}

function readAuthenticationErrorType(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined
  const type = (error as { type?: unknown }).type
  return typeof type === 'string' ? type : undefined
}

function readAuthenticationErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (error && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return String(error)
}

let manager: CodeBuddyAuthManager | undefined

export function getCodeBuddyAuthManager(): CodeBuddyAuthManager {
  manager ??= new CodeBuddyAuthManager()
  return manager
}
