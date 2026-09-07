import { z } from 'zod'
import { parse, type Register, stamp } from './business-shared.js'
import { sessionAuthority } from './daemon-authority.js'
import { DaemonClientError } from './daemon-client.js'
import { workfiles } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { createWorkfileRef, workfileExtension } from './workfile-ref.js'

const validatedWorkfile = z
  .object({ canonicalPath: z.string().min(1), filename: z.string().min(1) })
  .strict()

function publicWorkfile(row: typeof workfiles.$inferSelect) {
  return {
    id: row.id,
    computerId: row.computerId,
    sourceTaskId: row.sourceTaskId,
    sourceAgentId: row.sourceAgentId,
    filename: row.filename,
    extension: row.extension,
    createdAt: row.createdAt,
    workfileRef: createWorkfileRef(row),
  }
}

const workfileCreate: RpcHandler = async (ctx, raw) => {
  const input = parse(
    z.object({ sessionId: z.number().int().positive(), candidatePath: z.string().min(1) }).strict(),
    raw,
  )
  const authority = await sessionAuthority(ctx.deps.db.orm, input.sessionId)
  const endpoint = authority.computer.daemonEndpoint
  const computerToken = authority.computer.computerToken
  if (typeof endpoint !== 'string' || !endpoint)
    throw new RpcError('ComputerOffline', 'Computer is offline')
  if (typeof computerToken !== 'string')
    throw new RpcError('ComputerOffline', 'Computer is not enrolled')

  let validated: z.infer<typeof validatedWorkfile>
  try {
    validated = await ctx.deps.daemonClient.transient(
      endpoint,
      computerToken,
      'workfile/validate',
      input,
      validatedWorkfile,
      ctx.requestId,
    )
  } catch (error) {
    if (error instanceof DaemonClientError) {
      if (error.code === 'ComputerOffline')
        throw new RpcError('ComputerOffline', 'Computer is offline')
      if (error.code === 'DaemonTimeout')
        throw new RpcError('DaemonTimeout', 'Workfile validation timed out')
      if (error.code === 'DaemonRpcError') {
        const code = (error.data as { code?: string } | undefined)?.code
        if (code === 'PermissionDenied')
          throw new RpcError('PermissionDenied', 'Workfile must be inside the Session workdir')
        if (code === 'InvalidParams')
          throw new RpcError('InvalidParams', 'Workfile must be a regular file')
        if (code === 'WorkfileUnavailable')
          throw new RpcError('WorkfileUnavailable', 'Workfile is unavailable')
      }
      throw new RpcError('InvalidDaemonResponse', 'Daemon returned an invalid Workfile response')
    }
    throw error
  }

  const extension = workfileExtension(validated.filename)
  const [row] = await ctx.deps.db.orm
    .insert(workfiles)
    .values({
      computerId: Number(authority.computer.id),
      sourceTaskId: Number(authority.task.id),
      sourceAgentId: Number(authority.agent.id),
      canonicalPath: validated.canonicalPath,
      filename: validated.filename,
      extension,
      createdAt: stamp(),
    })
    .returning()
  if (!row) throw new RpcError('InternalError', 'Workfile creation failed')
  return publicWorkfile(row)
}

export function registerWorkfileRoutes(register: Register) {
  register('workfile/create', workfileCreate)
}
