import { eq } from 'drizzle-orm'
import { sessions } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'

export function requireComputerPrincipal(ctx: Parameters<RpcHandler>[0]) {
  if (!ctx.computerPrincipal)
    throw new RpcError('CredentialMissing', 'Computer credential is required', undefined, 401)
  return ctx.computerPrincipal
}

export function assertComputerIdentity(ctx: Parameters<RpcHandler>[0], computerId: number): void {
  const principal = requireComputerPrincipal(ctx)
  if (principal.computerId !== computerId)
    throw new RpcError(
      'ComputerIdentityMismatch',
      'Request Computer does not match the authenticated Computer',
      { authenticatedComputerId: principal.computerId, requestComputerId: computerId },
      403,
    )
}

export async function assertSessionComputer(
  ctx: Parameters<RpcHandler>[0],
  sessionId: number,
): Promise<void> {
  const principal = requireComputerPrincipal(ctx)
  return assertSessionBelongsToComputer(ctx, sessionId, principal.computerId)
}

export async function assertSessionBelongsToComputer(
  ctx: Parameters<RpcHandler>[0],
  sessionId: number,
  computerId: number,
): Promise<void> {
  const [session] = await ctx.deps.db.orm
    .select({ computerId: sessions.computerId })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1)
  if (!session) throw new RpcError('SessionNotFound', 'Session not found', { sessionId })
  if (session.computerId !== computerId)
    throw new RpcError(
      'ComputerIdentityMismatch',
      'Session does not belong to the authenticated Computer',
      {
        sessionId,
        sessionComputerId: session.computerId,
        authenticatedComputerId: computerId,
      },
      403,
    )
}
