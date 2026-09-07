import { eq } from 'drizzle-orm'
import type { BinaryResult } from './binary-result.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonPublicRpcError } from './daemon-error-mapping.js'
import { computers, workfiles } from './db/schema.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { parseWorkfileRef } from './workfile-ref.js'

function mapDaemonReadError(error: unknown): never {
  if (!(error instanceof DaemonClientError)) throw error
  const publicError = daemonPublicRpcError(error)
  if (publicError) throw publicError
  if (error.code === 'ComputerOffline')
    throw new RpcError('ComputerOffline', 'Workfile Computer is offline')
  if (error.code === 'DaemonTimeout')
    throw new RpcError('DaemonTimeout', 'Workfile response headers timed out')
  throw new RpcError('InvalidDaemonResponse', 'Daemon returned an invalid Workfile response')
}

export async function readWorkfileBinary(
  ctx: Parameters<RpcHandler>[0],
  value: string,
  signal?: AbortSignal,
): Promise<BinaryResult> {
  const location = parseWorkfileRef(value)
  const [row] = await ctx.deps.db.orm
    .select({
      workfile: workfiles,
      endpoint: computers.daemonEndpoint,
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
    })
    .from(workfiles)
    .leftJoin(computers, eq(computers.id, workfiles.computerId))
    .where(eq(workfiles.id, location.id))
  if (!row) throw new RpcError('ObjectNotFound', 'Workfile not found')
  if (
    row.workfile.computerId !== location.computerId ||
    row.workfile.extension !== location.extension
  )
    throw new RpcError('WorkfileReferenceMismatch', 'Workfile reference does not match metadata')
  if (row.deletedAt !== null || !row.endpoint || !row.computerToken)
    throw new RpcError('ComputerOffline', 'Workfile Computer is offline')

  let response: Response
  try {
    response = await ctx.deps.daemonClient.stream(
      row.endpoint,
      row.computerToken,
      'workfile/read',
      { canonicalPath: row.workfile.canonicalPath },
      ctx.requestId,
      signal,
    )
  } catch (error) {
    mapDaemonReadError(error)
  }
  const sizeHeader = response.headers.get('content-length')
  const sizeBytes = Number(sizeHeader)
  const mediaType = response.headers.get('content-type')
  if (
    !response.body ||
    sizeHeader === null ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes < 0 ||
    !mediaType
  ) {
    await response.body?.cancel().catch(() => undefined)
    throw new RpcError('InvalidDaemonResponse', 'Daemon returned invalid Workfile headers')
  }
  return {
    kind: 'binary',
    stream: response.body,
    sizeBytes,
    filename: row.workfile.filename,
    mediaType,
  }
}
