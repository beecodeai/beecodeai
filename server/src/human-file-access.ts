import { attachmentWirePath, parseAttachmentRef } from './attachment-ref.js'
import type { ServerDependencies } from './dependencies.js'
import { getActiveHumanSession } from './human-auth.js'
import type { RepoReadActor } from './repo-visibility.js'
import { type HumanPrincipal, RpcError } from './rpc.js'
import { deriveServerKey, resolveServerSecret } from './secret-box.js'
import { formatToken, nowSeconds, parseToken, signatureEquals, tokenSignature } from './token.js'
import { createWorkfileRef, parseWorkfileRef } from './workfile-ref.js'

/** 签名链接的独立有效期；与会话寿命取更早者（每次校验会话仍然有效）。 */
const FILE_ACCESS_TTL_SECONDS = 72 * 60 * 60
const FILE_ACCESS_KEY_SALT = 'beecodeai-file-access'
const FILE_ACCESS_KEY_INFO = 'file-access-v1'

/** 文件访问 token 的 HMAC key：主密钥派生，不落库；与 IdP / SecretBox 域分离。 */
export function deriveFileAccessKey(secret: string = resolveServerSecret()): Buffer {
  return deriveServerKey(FILE_ACCESS_KEY_SALT, FILE_ACCESS_KEY_INFO, secret)
}

/** 签发只需要登录会话 id；不再需要 raw Bearer / tokenHash。 */
export type HumanFileSigner = { id: number }

export function humanFileSigner(principal: HumanPrincipal): HumanFileSigner {
  return { id: principal.authSessionId }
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

/** 签名同时绑定会话 id、签发时间与资源 ref；消息带 file\n 域，和 IdP token 分开。 */
function signature(key: Buffer, sessionId: number, issuedAt: number, canonicalRef: string): string {
  return tokenSignature(key, `file\n${sessionId}.${issuedAt}\n${canonicalRef}`)
}

export function createFileAccessPaths(
  signer: HumanFileSigner,
  refs: readonly string[],
): Record<string, string> {
  if (refs.length === 0) return {}
  const issuedAt = nowSeconds()
  const key = deriveFileAccessKey()
  const result: Record<string, string> = {}
  for (const input of new Set(refs)) {
    const resource = canonicalResource(input)
    const sig = signature(key, signer.id, issuedAt, resource.ref)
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
  const key = deriveFileAccessKey()
  const expected = signature(key, parsed.id, parsed.time, resource.ref)
  if (
    !signatureEquals(parsed.signature, expected) ||
    nowSeconds() - parsed.time >= FILE_ACCESS_TTL_SECONDS
  )
    throw new RpcError('AuthenticationRequired', '文件访问凭证无效', undefined, 401)
  const session = await getActiveHumanSession(deps.db.orm, parsed.id)
  if (!session)
    throw new RpcError('HumanSessionInvalid', '登录状态已失效，请重新登录', undefined, 401)
  return { userId: session.userId, isSuperAdmin: session.isSuperAdmin }
}
