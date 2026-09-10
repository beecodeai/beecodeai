import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import type { BinaryResult } from './binary-result.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { computers, workfiles } from './db/schema.js'
import { resolveKnownContentType, resolveSampleContentType } from './mime-resolver.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { parseWorkfileRef } from './workfile-ref.js'

/** 未知扩展名 Workfile 的正文探测窗口（与 Git buffer_is_binary 一致）。 */
const WORKFILE_PROBE_LIMIT_BYTES = 8000

function mapDaemonReadError(error: unknown): never {
  if (!(error instanceof DaemonClientError)) throw error
  const rpcError = daemonRpcError(error)
  if (rpcError) throw rpcError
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
  if (!response.body || sizeHeader === null || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    await response.body?.cancel().catch(() => undefined)
    throw new RpcError('InvalidDaemonResponse', 'Daemon returned invalid Workfile headers')
  }

  // MIME 由 Server 单点派生：已知扩展名零探测直接透传；未知扩展名探测上游流前 8000 bytes，
  // 已读缓冲与剩余字节按原顺序拼成交付流，保证正文逐字节完整。
  const filename = row.workfile.filename
  const known = resolveKnownContentType(filename)
  let mediaType: string
  let stream: ReadableStream<Uint8Array> = response.body
  if (known) {
    mediaType = known
  } else {
    const reader = response.body.getReader()
    const buffered: Uint8Array[] = []
    let bufferedBytes = 0
    let upstreamDone = false
    try {
      while (bufferedBytes < WORKFILE_PROBE_LIMIT_BYTES) {
        const { done, value } = await reader.read()
        if (done) {
          upstreamDone = true
          break
        }
        buffered.push(value)
        bufferedBytes += value.length
      }
    } catch (error) {
      await reader.cancel(error instanceof Error ? error : undefined).catch(() => undefined)
      mapDaemonReadError(error)
    }
    const sample = new Uint8Array(Math.min(bufferedBytes, WORKFILE_PROBE_LIMIT_BYTES))
    let filled = 0
    for (const chunk of buffered) {
      if (filled >= sample.length) break
      const take = Math.min(chunk.length, sample.length - filled)
      sample.set(chunk.subarray(0, take), filled)
      filled += take
    }
    mediaType = resolveSampleContentType(filename, sample)
    stream = prependBufferedStream(buffered, reader, upstreamDone)
  }

  return {
    kind: 'binary',
    stream,
    sizeBytes,
    filename,
    mediaType,
  }
}

/** 把已缓冲的前缀与同一上游 reader 的剩余字节顺序拼成一个流；取消时释放上游。 */
function prependBufferedStream(
  buffered: Uint8Array[],
  reader: ReadableStreamDefaultReader<Uint8Array>,
  upstreamDone: boolean,
): ReadableStream<Uint8Array> {
  async function* deliver(): AsyncGenerator<Uint8Array> {
    try {
      for (const chunk of buffered) yield chunk
      if (upstreamDone) return
      while (true) {
        const { done, value } = await reader.read()
        if (done) return
        yield value
      }
    } finally {
      if (!upstreamDone) await reader.cancel().catch(() => undefined)
    }
  }
  return Readable.toWeb(Readable.from(deliver())) as ReadableStream<Uint8Array>
}
