import type { IncomingMessage, ServerResponse } from 'node:http'
import { eq } from 'drizzle-orm'
import type Provider from 'oidc-provider'
import { accountToEmail } from '../account-email.js'
import type { ServerOrm } from '../db/database.js'
import { users } from '../db/schema.js'
import { getActiveHumanSession } from '../human-session.js'
import type { SecretBox } from '../secret-box.js'
import { groupClaims, OIDC_GROUP_CLAIM, preferredUsername } from './oidc-claims.js'
import {
  giteaEntryWithReturn,
  isAllowedRedirect,
  isSafeGiteaReturnPath,
  type OidcRuntimeConfig,
  oidcRedirectUris,
  readOidcRuntimeConfig,
} from './oidc-config.js'
import { loadOidcProvider } from './oidc-provider-loader.js'
import {
  deriveOidcCookieKeys,
  expiredCookie,
  IDP_SESSION_COOKIE,
  IDP_SESSION_TTL_MS,
  idpSessionCookie,
  readCookie,
  signIdpSession,
  verifyIdpSession,
} from './oidc-session.js'
import { loadOrCreateSigningKeyPem, signingKeyPemToJwk } from './oidc-signing-key.js'
import { SsoTicketStore } from './oidc-ticket-store.js'
import { onUserinfoResponse } from './userinfo-hook.js'

const MESSAGE_NO_SESSION = '请通过艺爪编程 App 打开 Gitea（当前浏览器没有艺爪编程会话）。'
const MESSAGE_INVALID_TICKET = '登录链接已失效，请在艺爪编程 App 中重新打开 Gitea。'
const MESSAGE_NOT_CONFIGURED = '艺爪编程登录服务尚未配置。'
const MESSAGE_ERROR = '登录服务暂时不可用，请稍后重试。'

// provider 自带 Cookie 的显式名字：SSO 交接时要精确清掉 session，避免复用旧账号。
const PROVIDER_SESSION_COOKIE = 'beecodeai_oidc_session'
const PROVIDER_INTERACTION_COOKIE = 'beecodeai_oidc_interaction'
const PROVIDER_RESUME_COOKIE = 'beecodeai_oidc_resume'

class OidcNotConfiguredError extends Error {}

function writeHtml(res: ServerResponse, status: number, message: string): void {
  if (res.headersSent || res.writableEnded) return
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>艺爪编程</title></head><body style="margin:0;padding:32px;font-family:system-ui,-apple-system,sans-serif;line-height:1.6;color:#111"><p>${message}</p></body></html>`
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
  res.end(html)
}

/**
 * BeeCodeAI 作为 OIDC provider（Gitea 为 RP）。
 *
 * provider 惰性构建并按配置签名缓存；配置变更由 serverConfig/update 调 reloadConfig() 作废，
 * 下一次 /oauth 请求重建 —— 保存 client 凭据后不重启即生效。
 * 签名私钥是实例级单飞 Promise：同一实例并发只生成/落库一次，且持久化（jwks/kid 重启不变）。
 */
export class OidcService {
  readonly #orm: ServerOrm
  readonly #secretBox: SecretBox
  readonly #publicUrl: string
  readonly #tickets = new SsoTicketStore()
  #provider: Provider | null = null
  #callback: ((req: IncomingMessage, res: ServerResponse) => void) | null = null
  #signature: string | null = null
  #building: Promise<Provider> | null = null
  #buildingSignature: string | null = null
  #signingKeyPem: Promise<string> | null = null

  constructor(options: { orm: ServerOrm; secretBox: SecretBox; publicUrl: string }) {
    this.#orm = options.orm
    this.#secretBox = options.secretBox
    this.#publicUrl = options.publicUrl
  }

  createTicket(authSessionId: number, redirect: string, returnToPath?: string): string {
    return this.#tickets.create(
      authSessionId,
      redirect,
      returnToPath === undefined ? {} : { returnToPath },
    )
  }

  /** 配置变更后作废缓存的 provider；下一次 /oauth 请求重建。 */
  reloadConfig(): void {
    this.#provider = null
    this.#callback = null
    this.#signature = null
    this.#building = null
    this.#buildingSignature = null
  }

  async handleProvider(
    req: IncomingMessage,
    res: ServerResponse,
    options?: { onUserinfo?: (userId: number) => void },
  ): Promise<void> {
    try {
      const pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
      // §4.9：authorize（含 resume）必须有有效 IdP 会话。provider 自带会话默认 14 天，
      // 若只依赖 interaction 的校验，删掉/过期 IdP Cookie 后仍会被 provider 会话放行。
      if (pathname === '/oauth/authorize' || pathname.startsWith('/oauth/authorize/')) {
        if (
          !(await this.#authenticateIdpSession(readCookie(req.headers.cookie, IDP_SESSION_COOKIE)))
        )
          return writeHtml(res, 200, MESSAGE_NO_SESSION)
      }
      await this.#getProvider()
      if (!this.#callback) throw new Error('OIDC callback not initialized')
      if (pathname === '/oauth/userinfo' && req.method === 'GET' && options?.onUserinfo)
        onUserinfoResponse(res, options.onUserinfo)
      this.#callback(req, res)
    } catch (error) {
      if (error instanceof OidcNotConfiguredError)
        return writeHtml(res, 503, MESSAGE_NOT_CONFIGURED)
      console.error('[oidc] provider callback failed', error)
      writeHtml(res, 500, MESSAGE_ERROR)
    }
  }

  async handleInteraction(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const session = await this.#authenticateIdpSession(
        readCookie(req.headers.cookie, IDP_SESSION_COOKIE),
      )
      if (!session) return writeHtml(res, 200, MESSAGE_NO_SESSION)
      const provider = await this.#getProvider()
      const details = await provider.interactionDetails(req, res)
      if (details.prompt.name !== 'login') {
        console.error('[oidc] unexpected interaction prompt', { prompt: details.prompt.name })
        return writeHtml(res, 200, MESSAGE_NO_SESSION)
      }
      await provider.interactionFinished(
        req,
        res,
        { login: { accountId: String(session.userId), remember: true } },
        { mergeWithLastSubmission: false },
      )
    } catch (error) {
      if (error instanceof OidcNotConfiguredError)
        return writeHtml(res, 503, MESSAGE_NOT_CONFIGURED)
      console.error('[oidc] interaction failed', error)
      writeHtml(res, 500, MESSAGE_ERROR)
    }
  }

  async handleSso(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`)
      const token = url.searchParams.get('ticket')
      const ticket = token ? this.#tickets.consume(token) : null
      if (!ticket) return writeHtml(res, 400, MESSAGE_INVALID_TICKET)
      const config = await readOidcRuntimeConfig(this.#orm, this.#secretBox, this.#publicUrl)
      if (!config) return writeHtml(res, 503, MESSAGE_NOT_CONFIGURED)
      if (!isAllowedRedirect(config, ticket.redirect))
        return writeHtml(res, 400, MESSAGE_INVALID_TICKET)
      const { entry } = oidcRedirectUris(config)
      let location = ticket.redirect
      if (ticket.returnToPath !== undefined) {
        if (ticket.redirect !== entry || !isSafeGiteaReturnPath(ticket.returnToPath))
          return writeHtml(res, 400, MESSAGE_INVALID_TICKET)
        location = giteaEntryWithReturn(entry, ticket.returnToPath)
      }
      const active = await getActiveHumanSession(this.#orm, ticket.authSessionId)
      if (!active) return writeHtml(res, 400, MESSAGE_INVALID_TICKET)
      const secure = this.#publicUrl.startsWith('https://')
      res.writeHead(302, {
        // 同时清掉 provider 自带会话：否则换用户后 authorize 会复用旧账号会话，ticket 绑 authSessionId 失效。
        'set-cookie': [
          idpSessionCookie(signIdpSession(ticket.authSessionId), secure),
          expiredCookie(PROVIDER_SESSION_COOKIE),
          expiredCookie(`${PROVIDER_SESSION_COOKIE}.sig`),
        ],
        location,
        'cache-control': 'no-store',
      })
      res.end()
    } catch (error) {
      console.error('[oidc] sso handoff failed', error)
      writeHtml(res, 500, MESSAGE_ERROR)
    }
  }

  /** 纯验签 + 8h 之后按 authSessionId 查会话；返回 userId 供 interaction 使用。 */
  async #authenticateIdpSession(
    value: string | undefined,
  ): Promise<{ authSessionId: number; userId: number } | null> {
    const session = verifyIdpSession(value)
    if (!session) return null
    const active = await getActiveHumanSession(this.#orm, session.authSessionId)
    if (!active) return null
    return { authSessionId: active.id, userId: active.userId }
  }

  #signingKey(): Promise<string> {
    if (!this.#signingKeyPem) {
      this.#signingKeyPem = loadOrCreateSigningKeyPem(this.#orm, this.#secretBox).catch((error) => {
        this.#signingKeyPem = null
        throw error
      })
    }
    return this.#signingKeyPem
  }

  async #getProvider(): Promise<Provider> {
    const config = await readOidcRuntimeConfig(this.#orm, this.#secretBox, this.#publicUrl)
    if (!config) throw new OidcNotConfiguredError()
    const signature = JSON.stringify(config)
    if (this.#provider && this.#signature === signature) return this.#provider
    if (this.#building && this.#buildingSignature === signature) return this.#building
    const building = this.#buildProvider(config)
    this.#building = building
    this.#buildingSignature = signature
    try {
      const provider = await building
      this.#provider = provider
      this.#signature = signature
      return provider
    } finally {
      if (this.#building === building) {
        this.#building = null
        this.#buildingSignature = null
      }
    }
  }

  async #buildProvider(config: OidcRuntimeConfig): Promise<Provider> {
    const jwk = signingKeyPemToJwk(await this.#signingKey())
    const Provider = await loadOidcProvider()
    const provider = new Provider(config.issuer, {
      clients: [
        {
          client_id: config.clientId,
          client_secret: config.clientSecret,
          // OIDC client 白名单只放 Gitea 回调；/oauth/sso 的登录入口是 SSO 交接白名单，不是 OIDC redirect。
          redirect_uris: [oidcRedirectUris(config).callback],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'client_secret_basic',
          scope: 'openid profile email',
        },
      ],
      scopes: ['openid', 'profile', 'email'],
      claims: {
        openid: ['sub'],
        profile: ['name', 'preferred_username', OIDC_GROUP_CLAIM],
        email: ['email', 'email_verified'],
      },
      // 让 id_token 带上 profile/email claims；默认 true 会把 scope 收成 openid，只剩 sub。
      conformIdTokenClaims: false,
      responseTypes: ['code'],
      clientAuthMethods: ['client_secret_basic', 'client_secret_post'],
      // 只允许 RS256（默认 5 种算法）；key 在 enabledJWA 下，不是顶层。
      enabledJWA: { idTokenSigningAlgValues: ['RS256'] },
      features: {
        devInteractions: { enabled: false },
        registration: { enabled: false },
        introspection: { enabled: false },
        revocation: { enabled: false },
        deviceFlow: { enabled: false },
        pushedAuthorizationRequests: { enabled: false },
        rpInitiatedLogout: { enabled: false },
      },
      // 所有 provider 端点收敛到 /oauth/*，避免回落到默认的 /auth、/me、/token 等。
      routes: {
        authorization: '/oauth/authorize',
        token: '/oauth/token',
        userinfo: '/oauth/userinfo',
        jwks: '/oauth/jwks',
        introspection: '/oauth/introspect',
        revocation: '/oauth/revoke',
        end_session: '/oauth/session/end',
        device_authorization: '/oauth/device/auth',
        code_verification: '/oauth/device',
        registration: '/oauth/reg',
        pushed_authorization_request: '/oauth/request',
        challenge: '/oauth/challenge',
        credential: '/oauth/credential',
        backchannel_authentication: '/oauth/backchannel',
      },
      interactions: {
        url: (_ctx, interaction) => `/oauth/interaction/${interaction.uid}`,
      },
      cookies: {
        names: {
          session: PROVIDER_SESSION_COOKIE,
          interaction: PROVIDER_INTERACTION_COOKIE,
          resume: PROVIDER_RESUME_COOKIE,
        },
        keys: deriveOidcCookieKeys(),
      },
      // 纵深：provider 会话不长于 IdP 会话；真正的门禁是 authorize 前置校验。
      ttl: { Session: IDP_SESSION_TTL_MS / 1000 },
      jwks: { keys: [jwk] },
      // 预授权全部 scope，跳过 consent；必须 await save()，否则 code 指向不存在的 grantId。
      loadExistingGrant: async (ctx) => {
        const accountId = ctx.oidc.account?.accountId
        if (!accountId) return undefined
        const clientId = ctx.oidc.client?.clientId
        if (!clientId) return undefined
        const existingId = ctx.oidc.session?.grantIdFor(clientId)
        if (existingId) {
          const existing = await ctx.oidc.provider.Grant.find(existingId)
          if (existing) return existing
        }
        const grant = new ctx.oidc.provider.Grant({ accountId, clientId })
        grant.addOIDCScope('openid profile email')
        await grant.save()
        return grant
      },
      findAccount: async (_ctx, id) => {
        const userId = Number(id)
        if (!Number.isSafeInteger(userId) || userId <= 0) return undefined
        const [user] = await this.#orm
          .select({
            id: users.id,
            account: users.account,
            displayName: users.displayName,
            isSuperAdmin: users.isSuperAdmin,
            status: users.status,
          })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
        if (user === undefined) return undefined
        if (user.status !== 'active') return undefined
        return {
          accountId: String(user.id),
          async claims() {
            return {
              sub: String(user.id),
              preferred_username: preferredUsername(user.account, user.id),
              name: user.displayName,
              email: accountToEmail(user.account),
              email_verified: true,
              [OIDC_GROUP_CLAIM]: groupClaims(user.isSuperAdmin === true),
            }
          },
        }
      },
    })
    provider.on('server_error', (_ctx, error) => console.error('[oidc] server_error', error))
    provider.on('grant.error', (_ctx, error) =>
      console.error('[oidc] grant.error', error.error, error.error_detail ?? '', error.message),
    )
    provider.on('authorization.error', (_ctx, error) =>
      console.error(
        '[oidc] authorization.error',
        error.error,
        error.error_detail ?? '',
        error.message,
      ),
    )
    this.#callback = provider.callback()
    return provider
  }
}
