import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, isNull } from 'drizzle-orm'
import { attachmentRelativePath, parseAttachmentRef } from './attachment-ref.js'
import { authSessions, users } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import {
  fileRefReadAccess,
  repoPermissionDenied,
  repoReadActorForHuman,
} from './repo-visibility.js'
import { type HumanPrincipal, RpcError } from './rpc.js'
import { createWorkfileRef, parseWorkfileRef } from './workfile-ref.js'

type SessionSecret = { id: number; userId: number; tokenHash: Buffer; isSuperAdmin: boolean }
export type HumanFileSigner = Pick<SessionSecret, 'id' | 'tokenHash'>

export function humanFileSigner(principal: HumanPrincipal, rawToken: string): HumanFileSigner {
  return {
    id: principal.authSessionId,
    tokenHash: createHash('sha256').update(rawToken, 'utf8').digest(),
  }
}

function canonicalResource(ref: string): { ref: string; accessPath: string } {
  if (ref.startsWith('mention://attachment/')) {
    const location = parseAttachmentRef(ref)
    const relative = attachmentRelativePath(location)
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
  throw new RpcError('InvalidParams', 'Unsupported file reference')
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
      userStatus: users.status,
      isSuperAdmin: users.isSuperAdmin,
    })
    .from(authSessions)
    .innerJoin(users, eq(users.id, authSessions.userId))
    .where(and(eq(authSessions.id, authSessionId), isNull(authSessions.revokedAt)))
    .limit(1)
  if (row?.userStatus !== 'active')
    throw new RpcError('HumanSessionInvalid', 'Human session is invalid', undefined, 401)
  return {
    id: row.id,
    userId: row.userId,
    tokenHash: row.tokenHash,
    isSuperAdmin: row.isSuperAdmin === true,
  }
}

function signature(secret: Pick<SessionSecret, 'tokenHash'>, canonicalRef: string): string {
  return createHmac('sha256', secret.tokenHash).update(canonicalRef, 'utf8').digest('base64url')
}

export function createFileAccessPaths(
  signer: HumanFileSigner,
  refs: readonly string[],
): Record<string, string> {
  if (refs.length === 0) return {}
  const result: Record<string, string> = {}
  for (const input of new Set(refs)) {
    const resource = canonicalResource(input)
    result[resource.ref] =
      `${resource.accessPath}?accessToken=${signer.id}.${signature(signer, resource.ref)}`
  }
  return result
}

export async function authorizeFileAccess(
  deps: ServerDependencies,
  accessToken: string | undefined,
  canonicalRef: string,
): Promise<void> {
  const match = /^([1-9]\d*)\.([A-Za-z0-9_-]{43})$/.exec(accessToken ?? '')
  const authSessionId = Number(match?.[1])
  const actual = match?.[2]
  if (!match || !Number.isSafeInteger(authSessionId) || !actual)
    throw new RpcError('AuthenticationRequired', 'File authentication is required', undefined, 401)
  const resource = canonicalResource(canonicalRef)
  const secret = await activeSession(deps, authSessionId)
  const expected = signature(secret, resource.ref)
  const actualBytes = Buffer.from(actual, 'ascii')
  const expectedBytes = Buffer.from(expected, 'ascii')
  if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes))
    throw new RpcError('AuthenticationRequired', 'File authentication is required', undefined, 401)
  // 令牌只证「会话持有该 ref」；消费时再判一次可见性，资源转 private / 权限变更后旧令牌即失效。
  const actor = repoReadActorForHuman(secret.userId, secret.isSuperAdmin)
  const access = await fileRefReadAccess(deps.db.orm, actor, resource.ref)
  if (access === 'denied') repoPermissionDenied()
  if (access === 'missing') throw new RpcError('ObjectNotFound', 'File not found', undefined, 404)
  if (access === 'invalid') throw new RpcError('InvalidParams', 'Unsupported file reference')
}
