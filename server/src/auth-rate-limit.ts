import { LRUCache } from 'lru-cache'
import { accountKey } from './account.js'
import { RpcError } from './errors.js'
import type { HandlerCtx } from './rpc.js'

/** 账号维度（公开入口按 account，changePassword 按 userId）：容量 10、每 18s 补 1（稳态 4,800/天，等价固定窗口 3 分钟）。 */
export const AUTH_RATE_LIMIT_ACCOUNT_CAPACITY = 10
export const AUTH_RATE_LIMIT_ACCOUNT_REFILL_MS = 18_000
/** 来源 IP 维度：容量 60、每 3s 补 1（稳态 28,800/天），所有启用限流的入口合计（当前 5 个公开入口 + 认证的 changePassword）。 */
export const AUTH_RATE_LIMIT_IP_CAPACITY = 60
export const AUTH_RATE_LIMIT_IP_REFILL_MS = 3_000
/** 有界容器的内存硬上限；不是安全参数，只决定内存占用。 */
export const AUTH_RATE_LIMIT_MAX_KEYS = 100_000

const AUTH_RATE_LIMITED_METHODS = new Set<string>([
  'auth/bootstrap',
  'bootstrap/daemonInstallConfig',
  'daemon/computer/prepareInstallConfig',
  'auth/login',
  'auth/completeInvite',
  'auth/completePasswordReset',
  'auth/changePassword',
])

/** 只有这些业务 code 记为失败并消耗令牌；其余（参数错、已用/撤销/过期、系统已初始化等）走 release。 */
const AUTH_RATE_LIMIT_FAILURE_CODES: Record<string, readonly string[]> = {
  'auth/bootstrap': ['BootstrapCodeInvalid'],
  'bootstrap/daemonInstallConfig': ['BootstrapCodeInvalid'],
  'daemon/computer/prepareInstallConfig': [
    'InstallConfigInvalid',
    'ComputerNotFound',
    'EnrollmentCodeInvalid',
  ],
  'auth/login': ['AccountNotFound', 'PasswordIncorrect'],
  'auth/completeInvite': ['ActionCodeInvalid', 'ActionEmailMismatch'],
  'auth/completePasswordReset': ['ActionCodeInvalid', 'ActionEmailMismatch'],
  'auth/changePassword': ['CurrentPasswordIncorrect'],
}

export function isAuthRateLimitedMethod(method: string): boolean {
  return AUTH_RATE_LIMITED_METHODS.has(method)
}

/**
 * 取账号维度标识：
 * - changePassword 是已认证入口，取 principal.userId（同账号所有会话共享一个桶），不读 params；
 * - 其余公开入口取 params.account（trim + lowercase，与 normalizeAccount 口径一致）：只接受普通对象，
 *   null/数组/标量一律返回 undefined（按无账号、只按 IP 处理），不得抛错。
 */
export function authRateLimitIdentifier(
  method: string,
  params: unknown,
  principal?: { readonly userId: number },
): string | undefined {
  if (!isAuthRateLimitedMethod(method)) return undefined
  if (method === 'auth/changePassword')
    return principal === undefined ? undefined : String(principal.userId)
  if (typeof params !== 'object' || params === null || Array.isArray(params)) return undefined
  const account = (params as Record<string, unknown>).account
  if (typeof account !== 'string') return undefined
  return accountKey(account)
}

export function isAuthRateLimitFailure(method: string, error: unknown): boolean {
  if (!(error instanceof RpcError)) return false
  return AUTH_RATE_LIMIT_FAILURE_CODES[method]?.includes(error.code) ?? false
}

/** 失败返回：TooManyRequests + 429；message 与 data 用同一个向上取整后的秒数（老客户端直显 message 也知道等多久）。 */
export function authRateLimitedError(retryAfterMs: number): RpcError {
  const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000))
  const message =
    seconds < 60
      ? `尝试次数过多，请在 ${seconds} 秒后重试`
      : `尝试次数过多，请在 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒后重试`
  return new RpcError('TooManyRequests', message, { retryAfterSeconds: seconds }, 429)
}

interface Bucket {
  tokens: number
  inFlight: number
  lastRefillAt: number
}

interface BucketSpec {
  readonly key: string
  readonly capacity: number
  readonly refillMs: number
  readonly account: boolean
}

export interface AuthRateLimitTicketItem extends BucketSpec {
  readonly entry: Bucket
}

export interface AuthRateLimitTicket {
  readonly items: readonly AuthRateLimitTicketItem[]
  readonly accountKey?: string
  settled?: boolean
}

export interface AuthRateLimitDecision {
  allowed: boolean
  retryAfterMs: number
  ticket?: AuthRateLimitTicket
}

/**
 * 失败-only 令牌桶：
 * - 每键单源维护 `tokens / inFlight / lastRefillAt`，失败数由 `容量 - tokens - inFlight` 派生，不另存字段。
 * - `reserve`：同步两遍（先判全部键、再占全部键），任一键令牌不足则整批不占用；如此并发不可放大。
 * - `settle`：同步且恰好一次；failure 不返还，success/release 退还（账号 success 直接清零）。
 * - 只用传入的 `now`，不读系统时钟，确定性测试可复算。
 */
export class AuthRateLimiter {
  private readonly buckets: LRUCache<string, Bucket>

  constructor(maxKeys: number = AUTH_RATE_LIMIT_MAX_KEYS) {
    this.buckets = new LRUCache({ max: maxKeys })
  }

  get size(): number {
    return this.buckets.size
  }

  clear(): void {
    this.buckets.clear()
  }

  /** 补充上限 `容量 - inFlight`，不把在途已扣的格子补回来；时钟回拨产生的负 elapsed 由下面的 guard 直接返回。 */
  private refill(entry: Bucket, spec: BucketSpec, now: number): void {
    const elapsed = now - entry.lastRefillAt
    if (elapsed < spec.refillMs) return
    const added = Math.floor(elapsed / spec.refillMs)
    entry.tokens = Math.max(0, Math.min(spec.capacity - entry.inFlight, entry.tokens + added))
    entry.lastRefillAt += added * spec.refillMs
  }

  private specsFor(
    method: string,
    identifier: string | undefined,
    sourceIp: string | undefined,
  ): BucketSpec[] {
    const specs: BucketSpec[] = []
    if (identifier !== undefined) {
      // 公开入口的账号键是 account；已认证的 changePassword 用 userId，避免与账号键语义混淆。
      const accountKind = method === 'auth/changePassword' ? 'user' : 'account'
      specs.push({
        key: `${method}:${accountKind}:${identifier}`,
        capacity: AUTH_RATE_LIMIT_ACCOUNT_CAPACITY,
        refillMs: AUTH_RATE_LIMIT_ACCOUNT_REFILL_MS,
        account: true,
      })
    }
    if (sourceIp !== undefined)
      specs.push({
        key: `ip:${sourceIp}`,
        capacity: AUTH_RATE_LIMIT_IP_CAPACITY,
        refillMs: AUTH_RATE_LIMIT_IP_REFILL_MS,
        account: false,
      })
    return specs
  }

  reserve(
    method: string,
    identifier: string | undefined,
    sourceIp: string | undefined,
    now: number,
  ): AuthRateLimitDecision {
    const specs = this.specsFor(method, identifier, sourceIp)
    if (specs.length === 0) return { allowed: true, retryAfterMs: 0 }

    // 第一遍：补充已有键并判定全部键，避免 account 通过而 IP 触顶时半占用。
    let retryAfterMs = 0
    for (const spec of specs) {
      const entry = this.buckets.get(spec.key)
      if (entry) this.refill(entry, spec, now)
      const tokens = entry ? entry.tokens : spec.capacity
      if (tokens >= 1) continue
      const elapsed = Math.max(0, now - (entry ? entry.lastRefillAt : now))
      retryAfterMs = Math.max(retryAfterMs, spec.refillMs - (elapsed % spec.refillMs))
    }
    if (retryAfterMs > 0) return { allowed: false, retryAfterMs }

    // 第二遍：全部键各扣 1、在途加 1。
    const items: AuthRateLimitTicketItem[] = []
    for (const spec of specs) {
      let entry = this.buckets.get(spec.key)
      if (!entry) {
        entry = { tokens: spec.capacity, inFlight: 0, lastRefillAt: now }
        this.buckets.set(spec.key, entry)
      }
      entry.tokens -= 1
      entry.inFlight += 1
      items.push({ ...spec, entry })
    }
    const accountKey = items.find((item) => item.account)?.key
    return {
      allowed: true,
      retryAfterMs: 0,
      ticket: { items, ...(accountKey === undefined ? {} : { accountKey }) },
    }
  }

  settle(
    ticket: AuthRateLimitTicket,
    outcome: 'failure' | 'success' | 'release',
    // settle 不做补充，只用 entry 上的 lastRefillAt；参数保留以固定调用口径。
    _now: number,
  ): void {
    if (ticket.settled) return
    ticket.settled = true
    for (const item of ticket.items) {
      const entry = this.buckets.get(item.key)
      // 键被淘汰/重建后，旧 ticket 不得误改新桶。
      if (!entry || entry !== item.entry) continue
      entry.inFlight = Math.max(0, entry.inFlight - 1)
      if (outcome === 'failure') {
        // 失败占用令牌，不返还。
      } else if (outcome === 'success' && item.account) {
        entry.tokens = Math.max(0, item.capacity - entry.inFlight)
      } else {
        entry.tokens = Math.max(0, Math.min(item.capacity - entry.inFlight, entry.tokens + 1))
      }
      if (entry.tokens === item.capacity && entry.inFlight === 0) this.buckets.delete(item.key)
    }
  }
}

/** 只对公开敏感入口前置限流；其余方法直接执行，不改既有鉴权/授权语义。 */
export function withAuthRateLimit(
  ctx: HandlerCtx,
  method: string,
  params: unknown,
  run: () => Promise<unknown>,
): Promise<unknown> {
  if (!isAuthRateLimitedMethod(method)) return run()
  const identifier = authRateLimitIdentifier(method, params, ctx.humanPrincipal)
  const decision = ctx.deps.authRateLimiter.reserve(method, identifier, ctx.sourceIp, Date.now())
  if (!decision.allowed || decision.ticket === undefined)
    throw authRateLimitedError(decision.retryAfterMs)
  const ticket = decision.ticket
  return run().then(
    (result) => {
      ctx.deps.authRateLimiter.settle(ticket, 'success', Date.now())
      return result
    },
    (error) => {
      ctx.deps.authRateLimiter.settle(
        ticket,
        isAuthRateLimitFailure(method, error) ? 'failure' : 'release',
        Date.now(),
      )
      throw error
    },
  )
}
