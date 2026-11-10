import { describe, expect, it } from 'vitest'
import {
  type AuthRateLimitDecision,
  AuthRateLimiter,
  type AuthRateLimitTicket,
  authRateLimitedError,
  authRateLimitIdentifier,
  isAuthRateLimitedMethod,
  isAuthRateLimitFailure,
} from '../../src/auth-rate-limit.js'
import { errorCodeToHttpStatus, RpcError } from '../../src/errors.js'

interface Bucket {
  tokens: number
  inFlight: number
  lastRefillAt: number
}

function bucketOf(limiter: AuthRateLimiter, key: string): Bucket | undefined {
  return (limiter as unknown as { buckets: { get(key: string): Bucket | undefined } }).buckets.get(
    key,
  )
}

function ticketOf(decision: AuthRateLimitDecision): AuthRateLimitTicket {
  if (!decision.ticket) throw new Error('expected an allowed decision with a ticket')
  return decision.ticket
}

const ACCOUNT_KEY = 'auth/login:account:a@example.test'

describe('auth rate limiter (failure-only token bucket)', () => {
  it('allows a burst up to capacity and blocks the next reserve with a bounded retry', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      expect(decision.allowed, `attempt ${i + 1}`).toBe(true)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const blocked = limiter.reserve('auth/login', 'a@example.test', undefined, now)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterMs).toBeGreaterThan(0)
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(18_000)
  })

  it('refills exactly one token after one interval and blocks again once consumed', () => {
    const limiter = new AuthRateLimiter()
    const now = 5_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now).allowed).toBe(false)

    const refilled = limiter.reserve('auth/login', 'a@example.test', undefined, now + 18_000)
    expect(refilled.allowed).toBe(true)
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now + 18_000).allowed).toBe(
      false,
    )
  })

  it('isolates account keys and the shared per-IP key', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now).allowed).toBe(false)
    expect(limiter.reserve('auth/login', 'b@example.test', undefined, now).allowed).toBe(true)

    // 跨 60 个不同账号累计失败，触发的是共享的 IP 桶而非账号桶。
    for (let i = 0; i < 60; i += 1) {
      const decision = limiter.reserve('auth/login', `u${i}@example.test`, '1.1.1.1', now)
      expect(decision.allowed).toBe(true)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const ipBlocked = limiter.reserve('auth/login', 'fresh@example.test', '1.1.1.1', now)
    expect(ipBlocked.allowed).toBe(false)
    expect(ipBlocked.retryAfterMs).toBeGreaterThan(0)
    expect(ipBlocked.retryAfterMs).toBeLessThanOrEqual(3_000)
    expect(limiter.reserve('auth/login', 'fresh@example.test', '2.2.2.2', now).allowed).toBe(true)
  })

  it('refunds on success/release: account success clears, IP success does not consume, release is free', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 5; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const success = limiter.reserve('auth/login', 'a@example.test', undefined, now)
    limiter.settle(ticketOf(success), 'success', now)
    expect(bucketOf(limiter, ACCOUNT_KEY)).toBeUndefined()
    // 成功清零后仍可完整失败 10 次，第 11 次才拒绝。
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      expect(decision.allowed).toBe(true)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now).allowed).toBe(false)

    // 同 IP 连续成功登录不消耗 IP 桶：每次 reserve 后又 refund，键为空。
    const ipLimiter = new AuthRateLimiter()
    for (let i = 0; i < 100; i += 1) {
      const decision = ipLimiter.reserve('auth/login', 'a@example.test', '3.3.3.3', now)
      expect(decision.allowed).toBe(true)
      ipLimiter.settle(ticketOf(decision), 'success', now)
    }
    expect(bucketOf(ipLimiter, 'ip:3.3.3.3')).toBeUndefined()
    expect(ipLimiter.reserve('auth/login', 'a@example.test', '3.3.3.3', now).allowed).toBe(true)

    // release（参数错/DB 错等）不计数。
    const releaseLimiter = new AuthRateLimiter()
    const released = releaseLimiter.reserve('auth/login', 'a@example.test', '4.4.4.4', now)
    releaseLimiter.settle(ticketOf(released), 'release', now)
    expect(releaseLimiter.size).toBe(0)
  })

  it('exposes no-op for missing identifier and source IP, and deletes empty keys', () => {
    const limiter = new AuthRateLimiter()
    const decision = limiter.reserve('auth/login', undefined, undefined, 1_000)
    expect(decision.allowed).toBe(true)
    expect(decision.ticket).toBeUndefined()
    expect(limiter.size).toBe(0)

    const onlyIp = limiter.reserve('auth/login', undefined, '5.5.5.5', 1_000)
    expect(onlyIp.allowed).toBe(true)
    limiter.settle(ticketOf(onlyIp), 'release', 1_000)
    expect(bucketOf(limiter, 'ip:5.5.5.5')).toBeUndefined()
  })

  it('bounds the container and drops the oldest key when over capacity', () => {
    const limiter = new AuthRateLimiter(3)
    const now = 1_000
    for (let i = 0; i < 5; i += 1) {
      const decision = limiter.reserve('auth/login', `k${i}@example.test`, undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    expect(limiter.size).toBeLessThanOrEqual(3)
    // k0 已被淘汰，其封禁随之消失。
    expect(limiter.reserve('auth/login', 'k0@example.test', undefined, now).allowed).toBe(true)
  })

  it('makes reserve atomic under concurrency: only capacity in-flight occupy the key', () => {
    const limiter = new AuthRateLimiter()
    const decisions: AuthRateLimitDecision[] = []
    for (let i = 0; i < 100; i += 1)
      decisions.push(limiter.reserve('auth/login', 'a@example.test', undefined, 1_000))
    const allowed = decisions.filter((decision) => decision.allowed).length
    expect(allowed).toBe(10)
    expect(decisions.slice(0, 10).every((decision) => decision.allowed)).toBe(true)
    expect(decisions.slice(10).every((decision) => !decision.allowed)).toBe(true)
    const entry = bucketOf(limiter, ACCOUNT_KEY)
    expect(entry?.tokens).toBe(0)
    expect(entry?.inFlight).toBe(10)
    expect((entry?.tokens ?? 0) + (entry?.inFlight ?? 0)).toBe(10)
  })

  it('treats non-object params as no identifier without throwing', () => {
    expect(authRateLimitIdentifier('auth/login', { account: '  A@B.C ' })).toBe('a@b.c')
    for (const value of [
      null,
      [],
      123,
      'x',
      {},
      { account: '' },
      { account: 42 },
      { account: null },
    ]) {
      expect(authRateLimitIdentifier('auth/login', value)).toBeUndefined()
    }
    expect(authRateLimitIdentifier('auth/me', { account: 'a@b.c' })).toBeUndefined()
  })

  it('formats retryAfterSeconds with ceiling and shares the same value with message', () => {
    const oneMs = authRateLimitedError(1)
    expect((oneMs.data as { retryAfterSeconds: number }).retryAfterSeconds).toBe(1)
    expect(oneMs.message).toContain('1 秒')
    expect(oneMs.httpStatus).toBe(429)
    expect(oneMs.code).toBe('TooManyRequests')

    const nearFull = authRateLimitedError(17_999)
    expect((nearFull.data as { retryAfterSeconds: number }).retryAfterSeconds).toBe(18)
    expect(nearFull.message).toContain('18 秒')

    const overMinute = authRateLimitedError(65_000)
    expect((overMinute.data as { retryAfterSeconds: number }).retryAfterSeconds).toBe(65)
    expect(overMinute.message).toContain('1 分 5 秒')
    expect(errorCodeToHttpStatus('TooManyRequests')).toBe(429)
  })

  it('clamps a backwards clock so tokens and lastRefillAt do not move backwards', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000_000
    const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
    limiter.settle(ticketOf(decision), 'failure', now)
    const before = { ...(bucketOf(limiter, ACCOUNT_KEY) as Bucket) }

    limiter.reserve('auth/login', 'a@example.test', undefined, now - 500_000)
    const after = bucketOf(limiter, ACCOUNT_KEY) as Bucket
    expect(after.lastRefillAt).toBe(before.lastRefillAt)
    expect(after.tokens).toBeGreaterThanOrEqual(before.tokens - 1)
  })

  it('keeps retryAfterMs within one interval when the clock moves backwards on a blocked key', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const blocked = bucketOf(limiter, ACCOUNT_KEY) as Bucket
    expect(blocked.tokens).toBe(0)
    expect(blocked.inFlight).toBe(0)

    const backwards = limiter.reserve('auth/login', 'a@example.test', undefined, now - 500_000)
    expect(backwards.allowed).toBe(false)
    expect(backwards.retryAfterMs).toBeGreaterThan(0)
    expect(backwards.retryAfterMs).toBeLessThanOrEqual(18_000)
  })

  it('settles each ticket exactly once', () => {
    const limiter = new AuthRateLimiter()
    const ticket = ticketOf(limiter.reserve('auth/login', 'a@example.test', undefined, 1_000))
    limiter.settle(ticket, 'failure', 1_000)
    const first = { ...(bucketOf(limiter, ACCOUNT_KEY) as Bucket) }
    limiter.settle(ticket, 'failure', 1_000)
    limiter.settle(ticket, 'success', 1_000)
    expect({ ...(bucketOf(limiter, ACCOUNT_KEY) as Bucket) }).toEqual(first)
  })

  it('skips a stale ticket whose entry was evicted and rebuilt', () => {
    const limiter = new AuthRateLimiter(1)
    const now = 1_000
    const stale = ticketOf(limiter.reserve('auth/login', 'old@example.test', undefined, now))
    const staleKey = 'auth/login:account:old@example.test'

    limiter.reserve('auth/login', 'other@example.test', undefined, now)
    expect(bucketOf(limiter, staleKey)).toBeUndefined()
    limiter.reserve('auth/login', 'old@example.test', undefined, now)
    const rebuilt = bucketOf(limiter, staleKey) as Bucket
    const snapshot = { ...rebuilt }

    limiter.settle(stale, 'success', now)
    const after = bucketOf(limiter, staleKey) as Bucket
    expect(after.tokens).toBe(snapshot.tokens)
    expect(after.inFlight).toBe(snapshot.inFlight)
  })

  it('temporarily blocks while capacity is in-flight and recovers after release', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    const tickets: AuthRateLimitTicket[] = []
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/login', 'a@example.test', undefined, now)
      expect(decision.allowed).toBe(true)
      tickets.push(ticketOf(decision))
    }
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now).allowed).toBe(false)
    for (const ticket of tickets) limiter.settle(ticket, 'release', now + 30_000)
    expect(limiter.reserve('auth/login', 'a@example.test', undefined, now + 30_000).allowed).toBe(
      true,
    )
  })

  it('classifies only the public sensitive methods and their documented failure codes', () => {
    expect(isAuthRateLimitedMethod('auth/bootstrap')).toBe(true)
    expect(isAuthRateLimitedMethod('auth/login')).toBe(true)
    expect(isAuthRateLimitedMethod('auth/completeInvite')).toBe(true)
    expect(isAuthRateLimitedMethod('auth/completePasswordReset')).toBe(true)
    expect(isAuthRateLimitedMethod('auth/changePassword')).toBe(true)
    expect(isAuthRateLimitedMethod('server/health')).toBe(false)
    expect(isAuthRateLimitedMethod('auth/logout')).toBe(false)
    expect(isAuthRateLimitedMethod('auth/me')).toBe(false)

    expect(isAuthRateLimitFailure('auth/login', new RpcError('PasswordIncorrect', ''))).toBe(true)
    expect(isAuthRateLimitFailure('auth/login', new RpcError('AccountNotFound', ''))).toBe(true)
    expect(isAuthRateLimitFailure('auth/login', new RpcError('AccountDisabled', ''))).toBe(false)
    expect(isAuthRateLimitFailure('auth/login', new RpcError('InvalidParams', ''))).toBe(false)
    expect(isAuthRateLimitFailure('auth/bootstrap', new RpcError('BootstrapCodeInvalid', ''))).toBe(
      true,
    )
    expect(isAuthRateLimitFailure('auth/bootstrap', new RpcError('TooManyRequests', ''))).toBe(
      false,
    )
    expect(
      isAuthRateLimitFailure('auth/completeInvite', new RpcError('ActionEmailMismatch', '')),
    ).toBe(true)
    expect(
      isAuthRateLimitFailure('auth/completePasswordReset', new RpcError('ActionCodeInvalid', '')),
    ).toBe(true)
    expect(isAuthRateLimitFailure('auth/login', new Error('boom'))).toBe(false)
    expect(
      isAuthRateLimitFailure('auth/changePassword', new RpcError('CurrentPasswordIncorrect', '')),
    ).toBe(true)
    expect(isAuthRateLimitFailure('auth/changePassword', new RpcError('AccountDisabled', ''))).toBe(
      false,
    )
    expect(isAuthRateLimitFailure('auth/changePassword', new RpcError('TooManyRequests', ''))).toBe(
      false,
    )
  })
})

const CHANGE_PASSWORD_KEY = 'auth/changePassword:user:7'

describe('changePassword rate limiting', () => {
  it('keys changePassword by userId and ignores account for the account key', () => {
    expect(authRateLimitIdentifier('auth/changePassword', {}, { userId: 7 })).toBe('7')
    expect(
      authRateLimitIdentifier('auth/changePassword', { account: 'a@b.c' }, { userId: 7 }),
    ).toBe('7')
    expect(authRateLimitIdentifier('auth/changePassword', {}, undefined)).toBeUndefined()
  })

  it('blocks the same userId after capacity failures and refills one per interval', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/changePassword', '7', undefined, now)
      expect(decision.allowed, `attempt ${i + 1}`).toBe(true)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const blocked = limiter.reserve('auth/changePassword', '7', undefined, now)
    expect(blocked.allowed).toBe(false)
    expect(blocked.retryAfterMs).toBeGreaterThan(0)
    expect(blocked.retryAfterMs).toBeLessThanOrEqual(18_000)
    // 被拒的 reserve 不得占用或扣减令牌：10 次失败后 tokens 已为 0、无在途。
    const blockedEntry = bucketOf(limiter, CHANGE_PASSWORD_KEY)
    expect(blockedEntry?.tokens).toBe(0)
    expect(blockedEntry?.inFlight).toBe(0)
    expect(limiter.reserve('auth/changePassword', '7', undefined, now + 18_000).allowed).toBe(true)
  })

  it('isolates userIds from each other and from login account buckets', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 10; i += 1) {
      const decision = limiter.reserve('auth/changePassword', '7', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    expect(limiter.reserve('auth/changePassword', '7', undefined, now).allowed).toBe(false)
    expect(limiter.reserve('auth/changePassword', '8', undefined, now).allowed).toBe(true)
    expect(limiter.reserve('auth/login', '7@example.test', undefined, now).allowed).toBe(true)
  })

  it('clears the userId bucket on success and does not count release', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    for (let i = 0; i < 5; i += 1) {
      const decision = limiter.reserve('auth/changePassword', '7', undefined, now)
      limiter.settle(ticketOf(decision), 'failure', now)
    }
    const success = limiter.reserve('auth/changePassword', '7', undefined, now)
    limiter.settle(ticketOf(success), 'success', now)
    expect(bucketOf(limiter, CHANGE_PASSWORD_KEY)).toBeUndefined()

    const release = limiter.reserve('auth/changePassword', '7', '1.1.1.1', now)
    limiter.settle(ticketOf(release), 'release', now)
    expect(bucketOf(limiter, CHANGE_PASSWORD_KEY)).toBeUndefined()
    expect(bucketOf(limiter, 'ip:1.1.1.1')).toBeUndefined()
  })

  it('shares the per-IP bucket with the other auth entries (intentional)', () => {
    const limiter = new AuthRateLimiter()
    const now = 1_000
    const decision = limiter.reserve('auth/changePassword', '7', '1.1.1.1', now)
    limiter.settle(ticketOf(decision), 'failure', now)
    expect(bucketOf(limiter, CHANGE_PASSWORD_KEY)).toBeDefined()
    expect(bucketOf(limiter, 'ip:1.1.1.1')).toBeDefined()
  })
})
