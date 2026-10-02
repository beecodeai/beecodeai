import { eq } from 'drizzle-orm'
import { computers, sessions } from './db/schema.js'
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
    `Credential scheme ${actual} is not accepted by this route`,
    { expectedScheme: expected, actualScheme: actual },
    401,
  )
}

async function humanAuth(
  deps: ServerDependencies,
  authorization: string | undefined,
): Promise<RequestAuth> {
  const parsed = parseAuthorization(authorization)
  if (!parsed)
    throw new RpcError('AuthenticationRequired', 'Human authentication is required', undefined, 401)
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
    })
    .from(computers)
    .where(eq(computers.id, token.computerId))
    .limit(1)
  if (!computer)
    throw new RpcError('ComputerTokenInvalid', 'Computer token is invalid', undefined, 401)
  if (computer.deletedAt !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computerId: computer.id })
  if (
    computer.computerToken === null ||
    !constantTimeEqual(
      deps.secretBox.open(SECRET_AAD.computersComputerToken, computer.computerToken),
      token.raw,
    )
  )
    throw new RpcError('ComputerTokenInvalid', 'Computer token is invalid', undefined, 401)
  return { audience: 'computer', computerId: computer.id }
}

function parseComputerCredential(authorization: string | undefined): {
  computerId: number
  raw: string
} {
  if (authorization === undefined)
    throw new RpcError('CredentialMissing', 'Computer credential is required', undefined, 401)
  const parsed = parseAuthorization(authorization)
  if (!parsed)
    throw new RpcError('CredentialMalformed', 'Authorization header is malformed', undefined, 401)
  if (!isScheme(parsed, 'Computer')) audienceMismatch('Computer', parsed.scheme)
  const match = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(parsed.value)
  const computerId = match ? Number(match[1]) : Number.NaN
  if (!match || !Number.isSafeInteger(computerId))
    throw new RpcError('ComputerTokenInvalid', 'Computer token is invalid', undefined, 401)
  return { computerId, raw: parsed.value }
}

function callerSessionId(raw: string | undefined): number {
  if (raw === undefined)
    throw new RpcError('CallerSessionMissing', 'Caller Session ID is required', undefined, 401)
  if (!/^[1-9][0-9]*$/.test(raw))
    throw new RpcError('CallerSessionMalformed', 'Caller Session ID must be a positive integer', {
      value: raw,
    })
  const value = Number(raw)
  if (!Number.isSafeInteger(value))
    throw new RpcError('CallerSessionMalformed', 'Caller Session ID is outside the safe range', {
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
  if (!session) throw new RpcError('SessionNotFound', 'Session not found', { sessionId })
  if (session.computerId !== computerPrincipal.computerId)
    throw new RpcError(
      'AgentSessionIdentityMismatch',
      'Caller Session does not belong to the authenticated Computer',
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
      throw new RpcError('PermissionDenied', 'Superadmin permission is required', undefined, 403)
    return auth
  }
  if (audience === 'computer') {
    const computerPrincipal = await authenticateComputerToken(deps, headers.authorization)
    return { computerPrincipal }
  }
  if (audience === 'enrollment') {
    if (headers.authorization === undefined)
      throw new RpcError('CredentialMissing', 'Enrollment credential is required', undefined, 401)
    const parsed = parseAuthorization(headers.authorization)
    if (!parsed)
      throw new RpcError('CredentialMalformed', 'Authorization header is malformed', undefined, 401)
    if (!isScheme(parsed, 'Bearer')) audienceMismatch('Bearer', parsed.scheme)
    if (!/^[A-Za-z0-9_-]{12}$/.test(parsed.value))
      throw new RpcError('EnrollmentCodeInvalid', 'Enrollment code is invalid', undefined, 401)
    return { rawEnrollmentCode: parsed.value }
  }
  const parsed = parseAuthorization(headers.authorization)
  if (isScheme(parsed, 'Computer'))
    return agentAuth(deps, headers.authorization, headers.callerSession)
  return humanAuth(deps, headers.authorization)
}
