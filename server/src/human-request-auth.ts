import { eq } from 'drizzle-orm'
import { computers, sessions, users } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import { humanFileSigner } from './human-file-access.js'
import type { RouteAudience } from './route-audience.js'
import { type AgentSessionPrincipal, type ComputerPrincipal, RpcError } from './rpc.js'
import { constantTimeEqual } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'

export interface RequestAuth {
  humanPrincipal?: Awaited<ReturnType<ServerDependencies['humanAuth']['authenticateHumanToken']>>
  humanFileSigner?: ReturnType<typeof humanFileSigner>
  rawHumanToken?: string
  rawEnrollmentCode?: string
  computerPrincipal?: ComputerPrincipal
  agentPrincipal?: AgentSessionPrincipal
}

type ParsedAuthorization = { scheme: string; value: string }

function parseAuthorization(authorization: string | undefined): ParsedAuthorization | undefined {
  if (authorization === undefined) return undefined
  const match = /^([^\s]+)[ \t]+([^\s]+)$/.exec(authorization)
  if (!match?.[1] || !match[2]) return undefined
  return { scheme: match[1], value: match[2] }
}

const isScheme = (parsed: ParsedAuthorization | undefined, scheme: string) =>
  parsed?.scheme.toLowerCase() === scheme.toLowerCase()

function audienceMismatch(expected: string, actual: string): never {
  throw new RpcError(
    'CredentialAudienceMismatch',
    `此接口不接受 ${actual} 凭证`,
    { expectedScheme: expected, actualScheme: actual },
    401,
  )
}

async function humanAuth(
  deps: ServerDependencies,
  authorization: string | undefined,
): Promise<RequestAuth> {
  const parsed = parseAuthorization(authorization)
  if (!parsed) throw new RpcError('AuthenticationRequired', '需要用户账号登录', undefined, 401)
  if (!isScheme(parsed, 'Bearer')) audienceMismatch('Bearer', parsed.scheme)
  const humanPrincipal = await deps.humanAuth.authenticateHumanToken(parsed.value)
  return {
    humanPrincipal,
    humanFileSigner: humanFileSigner(humanPrincipal, parsed.value),
    rawHumanToken: parsed.value,
  }
}

export async function authenticateComputerToken(
  deps: ServerDependencies,
  authorization: string | undefined,
): Promise<ComputerPrincipal> {
  const token = parseComputerCredential(authorization)
  const [computer] = await deps.db.orm
    .select({
      id: computers.id,
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
      ownerIsReadOnly: users.isReadOnly,
    })
    .from(computers)
    .innerJoin(users, eq(users.id, computers.ownerUserId))
    .where(eq(computers.id, token.computerId))
    .limit(1)
  if (!computer) throw new RpcError('ComputerTokenInvalid', '电脑令牌无效', undefined, 401)
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', '电脑已被删除', { computerId: computer.id })
  if (
    computer.computerToken === null ||
    !constantTimeEqual(
      deps.secretBox.open(SECRET_AAD.computersComputerToken, computer.computerToken),
      token.raw,
    )
  )
    throw new RpcError('ComputerTokenInvalid', '电脑令牌无效', undefined, 401)
  return {
    audience: 'computer',
    computerId: computer.id,
    ownerIsReadOnly: computer.ownerIsReadOnly,
  }
}

function parseComputerCredential(authorization: string | undefined): {
  computerId: number
  raw: string
} {
  if (authorization === undefined)
    throw new RpcError('CredentialMissing', '缺少电脑凭证', undefined, 401)
  const parsed = parseAuthorization(authorization)
  if (!parsed) throw new RpcError('CredentialMalformed', '认证请求头格式错误', undefined, 401)
  if (!isScheme(parsed, 'Computer')) audienceMismatch('Computer', parsed.scheme)
  const match = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(parsed.value)
  const computerId = match ? Number(match[1]) : Number.NaN
  if (!match || !Number.isSafeInteger(computerId))
    throw new RpcError('ComputerTokenInvalid', '电脑令牌无效', undefined, 401)
  return { computerId, raw: parsed.value }
}

function callerSessionId(raw: string | undefined): number {
  if (raw === undefined)
    throw new RpcError('CallerSessionMissing', '缺少调用会话 ID', undefined, 401)
  if (!/^[1-9][0-9]*$/.test(raw))
    throw new RpcError('CallerSessionMalformed', '调用会话 ID 必须是正整数', {
      value: raw,
    })
  const value = Number(raw)
  if (!Number.isSafeInteger(value))
    throw new RpcError('CallerSessionMalformed', '调用会话 ID 超出安全范围', {
      value: raw,
    })
  return value
}

async function agentAuth(
  deps: ServerDependencies,
  authorization: string | undefined,
  callerSession: string | undefined,
): Promise<RequestAuth> {
  const computerPrincipal = await authenticateComputerToken(deps, authorization)
  const sessionId = callerSessionId(callerSession)
  const [session] = await deps.db.orm
    .select({
      sessionId: sessions.id,
      taskId: sessions.taskId,
      agentId: sessions.agentId,
      computerId: sessions.computerId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!session) throw new RpcError('SessionNotFound', '会话不存在', { sessionId })
  if (session.computerId !== computerPrincipal.computerId)
    throw new RpcError(
      'AgentSessionIdentityMismatch',
      '调用会话不属于已认证的电脑',
      {
        sessionId,
        sessionComputerId: session.computerId,
        authenticatedComputerId: computerPrincipal.computerId,
      },
      403,
    )
  return {
    computerPrincipal,
    agentPrincipal: {
      audience: 'computer',
      sessionId: session.sessionId,
      taskId: session.taskId,
      agentId: session.agentId,
      computerId: session.computerId,
      ownerIsReadOnly: computerPrincipal.ownerIsReadOnly,
    },
  }
}

export async function authenticateRpcRequest(
  deps: ServerDependencies,
  method: string,
  audience: RouteAudience,
  headers: { authorization?: string; callerSession?: string },
): Promise<RequestAuth> {
  if (audience === 'public') {
    if (method !== 'auth/logout') return {}
    const parsed = parseAuthorization(headers.authorization)
    return parsed && isScheme(parsed, 'Bearer') ? { rawHumanToken: parsed.value } : {}
  }
  if (audience === 'human') return humanAuth(deps, headers.authorization)
  if (audience === 'superadmin') {
    const auth = await humanAuth(deps, headers.authorization)
    if (auth.humanPrincipal?.isSuperAdmin !== true)
      throw new RpcError('PermissionDenied', '需要超级管理员权限', undefined, 403)
    return auth
  }
  if (audience === 'computer') {
    const computerPrincipal = await authenticateComputerToken(deps, headers.authorization)
    return { computerPrincipal }
  }
  if (audience === 'enrollment') {
    if (headers.authorization === undefined)
      throw new RpcError('CredentialMissing', '缺少注册凭证', undefined, 401)
    const parsed = parseAuthorization(headers.authorization)
    if (!parsed) throw new RpcError('CredentialMalformed', '认证请求头格式错误', undefined, 401)
    if (!isScheme(parsed, 'Bearer')) audienceMismatch('Bearer', parsed.scheme)
    if (!/^[A-Za-z0-9_-]{12}$/.test(parsed.value))
      throw new RpcError('EnrollmentCodeInvalid', '注册码无效', undefined, 401)
    return { rawEnrollmentCode: parsed.value }
  }
  const parsed = parseAuthorization(headers.authorization)
  if (isScheme(parsed, 'Computer'))
    return agentAuth(deps, headers.authorization, headers.callerSession)
  return humanAuth(deps, headers.authorization)
}
