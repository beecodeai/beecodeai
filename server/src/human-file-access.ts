import { and, eq, isNull } from 'drizzle-orm'
import { attachmentWirePath, parseAttachmentRef } from './attachment-ref.js'
import { authSessions, users } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { sha256 } from './hash.js'
import { SESSION_TTL_MS } from './human-auth.js'
import type { RepoReadActor } from './repo-visibility.js'
import { type HumanPrincipal, RpcError } from './rpc.js'
import { formatToken, nowSeconds, parseToken, signatureEquals, tokenSignature } from './token.js'
import { createWorkfileRef, parseWorkfileRef } from './workfile-ref.js'

/** 签名链接的独立有效期；与会话寿命取更早者（每次校验会话仍然有效）。 */
const FILE_ACCESS_TTL_SECONDS = 72 * 60 * 60

type SessionSecret = {
  id: number
  userId: number
  tokenHash: Buffer
  createdAt: number
  isSuperAdmin: boolean
}
export type HumanFileSigner = Pick<SessionSecret, 'id' | 'tokenHash'>

export function humanFileSigner(principal: HumanPrincipal, rawToken: string): HumanFileSigner {
  return {
    id: principal.authSessionId,
    tokenHash: sha256(rawToken),
  }
}

function canonicalResource(ref: string): { ref: string; accessPath: string } {
  if (ref.startsWith('mention://attachment/')) {
    const relative = attachmentWirePath(parseAttachmentRef(ref))
    return { ref: `mention://attachment/${relative}`, accessPath: `/api/attachment/${relative}` }
  }
  if (ref.startsWith('mention://workfile/')) {
    const location = parseWorkfileRef(ref)
    const canonical = createWorkfileRef(location)
    return {
      ref: canonical,
      accessPath: `/api/workfile/${canonical.slice('mention://workfile/'.length)}`,
    }
  }
  throw new RpcError('InvalidParams', '不支持的文件引用')
}

export function tryCanonicalFileRef(ref: string): string | undefined {
  if (!ref.startsWith('mention://attachment/') && !ref.startsWith('mention://workfile/'))
    return undefined
  try {
    return canonicalResource(ref).ref
  } catch (error) {
    if (error instanceof RpcError && error.code === 'InvalidParams') return undefined
    throw error
  }
}

async function activeSession(
  deps: ServerDependencies,
  authSessionId: number,
): Promise<SessionSecret> {
  const [row] = await deps.db.orm
    .select({
      id: authSessions.id,
      userId: authSessions.userId,
      tokenHash: authSessions.tokenHash,
      createdAt: authSessions.createdAt,
      userStatus: users.status,
      isSuperAdmin: users.isSuperAdmin,
    })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.id, authSessionId), isNull(authSessions.revokedAt)))
    .limit(1)
  if (row?.userStatus !== 'active' || Date.now() - row.createdAt > SESSION_TTL_MS)
    throw new RpcError('HumanSessionInvalid', '登录状态已失效，请重新登录', undefined, 401)
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    createdAt: row.createdAt,
    isSuperAdmin: row.isSuperAdmin === true,
  }
}

/** 签名同时绑定会话 id、签发时间与资源 ref：三段 token 的任一段被改或换资源都签不过。 */
function signature(
  secret: Pick<SessionSecret, 'tokenHash'>,
  sessionId: number,
  issuedAt: number,
  canonicalRef: string,
): string {
  return tokenSignature(secret.tokenHash, `${sessionId}.${issuedAt}\n${canonicalRef}`)
}

export function createFileAccessPaths(
  signer: HumanFileSigner,
  refs: readonly string[],
): Record<string, string> {
  if (refs.length === 0) return {}
  const issuedAt = nowSeconds()
  const result: Record<string, string> = {}
  for (const input of new Set(refs)) {
    const resource = canonicalResource(input)
    const sig = signature(signer, signer.id, issuedAt, resource.ref)
    result[resource.ref] =
      `${resource.accessPath}?accessToken=${formatToken(signer.id, issuedAt, sig)}`
  }
  return result
}

export async function authorizeFileAccess(
  deps: ServerDependencies,
  accessToken: string | undefined,
  canonicalRef: string,
): Promise<RepoReadActor> {
  const parsed = parseToken(accessToken)
  if (!parsed) throw new RpcError('AuthenticationRequired', '文件访问凭证无效', undefined, 401)
  const resource = canonicalResource(canonicalRef)
  const secret = await activeSession(deps, parsed.id)
  const expected = signature(secret, parsed.id, parsed.time, resource.ref)
  if (
    !signatureEquals(parsed.signature, expected) ||
    nowSeconds() - parsed.time >= FILE_ACCESS_TTL_SECONDS
  )
    throw new RpcError('AuthenticationRequired', '文件访问凭证无效', undefined, 401)
  return { userId: secret.userId, isSuperAdmin: secret.isSuperAdmin }
}
