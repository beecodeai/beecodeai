import { randomBytes } from 'node:crypto'

export const SSO_TICKET_TTL_MS = 60_000

export interface SsoTicket {
  authSessionId: number
  redirect: string
  /** 登录完成后的 Gitea 站内路径；只有 /oauth/sso 交接时使用。 */
  returnToPath?: string
  expiresAt: number
}

export interface SsoTicketOptions {
  returnToPath?: string
  now?: number
}

/**
 * 一次性 SSO ticket：内存 Map，重启即丢。redirect 在签发时确定并存入 ticket，
 * 交接 URL 只带 ticket，避免 URL 上出现第二个 redirect 真源。
 * App 每次打开 Gitea 都会重新签发，正常使用无感；只有「已签发但 60s 内 Server 重启」才需重开。
 */
export class SsoTicketStore {
  readonly #tickets = new Map<string, SsoTicket>()

  create(authSessionId: number, redirect: string, options: SsoTicketOptions = {}): string {
    const now = options.now ?? Date.now()
    this.#removeExpired(now)
    const token = randomBytes(32).toString('base64url')
    const ticket: SsoTicket = {
      authSessionId,
      redirect,
      expiresAt: now + SSO_TICKET_TTL_MS,
      ...(options.returnToPath === undefined ? {} : { returnToPath: options.returnToPath }),
    }
    this.#tickets.set(token, ticket)
    return token
  }

  /** 取出即删除（一次性）；不存在或已过期返回 null。 */
  consume(token: string, now: number = Date.now()): SsoTicket | null {
    const ticket = this.#tickets.get(token)
    if (ticket === undefined) return null
    this.#tickets.delete(token)
    return ticket.expiresAt > now ? ticket : null
  }

  #removeExpired(now: number): void {
    for (const [token, ticket] of this.#tickets) {
      if (ticket.expiresAt <= now) this.#tickets.delete(token)
    }
  }
}
