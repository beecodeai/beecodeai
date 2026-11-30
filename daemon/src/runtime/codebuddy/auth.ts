import type { AuthEnvironment, AuthenticateOptions, LogoutOptions } from '@tencent-ai/agent-sdk'
import { createCodeBuddySdkLaunch, resolveCodeBuddyIdentity } from './context'
import { readCodeBuddyLoginState } from './login-state'
import { clearCodeBuddyModelCache } from './model-cache'

export type CodeBuddyAuthEnvironment = Extract<AuthEnvironment, 'internal' | 'external'>
export type CodeBuddyAuthStatus = 'pending' | 'succeeded' | 'failed' | 'expired'

export interface CodeBuddyAuthStartResult {
  attemptId: string
  authUrl: string
  /** SDK 安全网：5 分钟后一定结束。 */
  expiresAt: number
  /** 授权链接自己的有效期（发布时刻 + 60 秒，CLI 的 control request 超时）；界面倒计时用。 */
  linkExpiresAt: number
}

export interface CodeBuddyAuthStatusResult {
  status: CodeBuddyAuthStatus
  /** 授权链接发布时刻 + 60 秒（CLI 的 control request 超时常量）；仅供界面倒计时。 */
  linkExpiresAt?: number
  /** 中文人话，界面直接显示。 */
  error?: string
  /** SDK / CLI 原始错误，进详情与日志。 */
  errorDetail?: string
}

interface AuthAttempt {
  controller: AbortController
  rejectUrl: (error: unknown) => void
  expiresAt: number
  linkExpiresAt?: number
  status: CodeBuddyAuthStatus
  error?: string
  errorDetail?: string
  cleanupTimer?: ReturnType<typeof setTimeout>
}

interface CodeBuddyAuthSdk {
  authenticate(options: AuthenticateOptions): Promise<unknown>
  logout(options: LogoutOptions): Promise<void>
}

const AUTH_TIMEOUT_MS = 5 * 60 * 1000
const TERMINAL_RETENTION_MS = 60 * 1000
/**
 * CLI 对每个 control request 固定 60 秒超时（`requestTimeoutMs: 6e4`），authenticate 覆盖整个
 * 登录过程，所以授权链接给出去后约 60 秒就会被 CLI 自己结束。这里用它只是给界面倒计时，
 * 不改 SDK 的 5 分钟安全网；CLI 升级后要复测这个值。
 */
const AUTH_LINK_TTL_MS = 60 * 1000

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

      const launch = createCodeBuddySdkLaunch(identity)
      const sdk = await this.loadSdk()
      if (this.#attempts.get(attemptId) !== attempt) throw new Error('CodeBuddy 登录已取消')
      const common = {
        environment,
        pathToCodebuddyCode: launch.path,
        ...(launch.executable ? { executable: launch.executable } : {}),
        env: identity.environment,
      }

      void (async () => {
        await sdk.logout({ ...common, signal: controller.signal })
        if (this.#attempts.get(attemptId) !== attempt) return
        await sdk.authenticate({
          ...common,
          timeout: AUTH_TIMEOUT_MS,
          signal: controller.signal,
          onAuthUrl: ({ authUrl }) => {
            if (this.#attempts.get(attemptId) !== attempt) return
            urlPublished = true
            attempt.linkExpiresAt = Date.now() + AUTH_LINK_TTL_MS
            resolveUrl(authUrl)
          },
        })
      })().then(
        () => {
          if (!urlPublished) rejectUrl(new Error('CodeBuddy 未生成登录链接'))
          clearCodeBuddyModelCache()
          this.#settle(attemptId, 'succeeded')
        },
        (error) => {
          const type = readAuthenticationErrorType(error)
          if (type === 'cancelled') return
          const status = type === 'timeout' ? 'expired' : 'failed'
          const detail = readAuthenticationErrorMessage(error)
          rejectUrl(error)
          this.#settle(attemptId, status, authErrorMessage(type), detail)
        },
      )

      const authUrl = await urlReady
      return {
        attemptId,
        authUrl,
        expiresAt,
        linkExpiresAt: attempt.linkExpiresAt ?? Date.now() + AUTH_LINK_TTL_MS,
      }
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
      ...(attempt.linkExpiresAt ? { linkExpiresAt: attempt.linkExpiresAt } : {}),
      ...(attempt.error ? { error: attempt.error } : {}),
      ...(attempt.errorDetail ? { errorDetail: attempt.errorDetail } : {}),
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

  /**
   * 退出当前 CLI 会话。
   *
   * 不传 environment：CLI 的 logout 在没给 environment/endpoint 时不做环境切换，直接用会话自带的
   * refresh token 撤销服务端会话并清本机会话（.info 改名备份 + 写 .logged-out）。不靠域名猜环境。
   *
   * 退出后重读会话文件自证：返回 true 表示确实没有会话了；false 表示还在（界面按失败处理）。
   */
  async logout(): Promise<boolean> {
    const identity = await resolveCodeBuddyIdentity()
    if (!identity) throw new Error('CodeBuddy 未安装或无法启动')
    const launch = createCodeBuddySdkLaunch(identity)
    const sdk = await this.loadSdk()
    await sdk.logout({
      pathToCodebuddyCode: launch.path,
      ...(launch.executable ? { executable: launch.executable } : {}),
      env: identity.environment,
    })
    const state = await readCodeBuddyLoginState({ env: identity.environment })
    clearCodeBuddyModelCache()
    return state.state === 'none'
  }

  #settle(
    attemptId: string,
    status: CodeBuddyAuthStatus,
    error?: string,
    errorDetail?: string,
  ): void {
    const attempt = this.#attempts.get(attemptId)
    if (!attempt) return
    attempt.status = status
    attempt.error = error
    attempt.errorDetail = errorDetail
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

/** 中文映射只在这一处：界面直接显示 error，不再按类型判断。 */
export function authErrorMessage(type: string | undefined): string {
  switch (type) {
    case 'timeout':
      return 'CodeBuddy 登录超时，请重试'
    case 'network_error':
      return '连不上 CodeBuddy，请检查网络后重试'
    case 'invalid_method':
      return 'CodeBuddy 登录失败，请重试'
    default:
      // auth_failed 与任何未知类型都落到同一句事实文案。
      return 'CodeBuddy 登录未完成，请重试'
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
