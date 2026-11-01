import { Readable } from 'node:stream'
import type { ReadableStreamDefaultReader as NodeReadableStreamDefaultReader } from 'node:stream/web'
import { eq } from 'drizzle-orm'
import { type BinaryResult, emptyBinaryStream } from './binary-result.js'
import { parseByteRange } from './byte-range.js'
import { DaemonClientError } from './daemon-client.js'
import { daemonRpcError } from './daemon-error-mapping.js'
import { computers, workfiles } from './db/schema.js'
import { resolveKnownContentType, resolveSampleContentType } from './mime-resolver.js'
import type { RepoReadActor } from './repo-visibility.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { assertWorkfileReadable } from './workfile-access.js'
import { parseWorkfileRef, workfileLocationMatches } from './workfile-ref.js'

/** 未知扩展名 Workfile 的正文探测窗口（与 Git buffer_is_binary 一致）。 */
const WORKFILE_PROBE_LIMIT_BYTES = 8000
/** 元数据探测单次最多读取的响应体字节数，抵御忽略 range 的错误 daemon（只改 Server）。 */
const PROBE_READ_CAP = WORKFILE_PROBE_LIMIT_BYTES

function mapDaemonReadError(error: unknown): never {
  if (!(error instanceof DaemonClientError)) throw error
  const rpcError = daemonRpcError(error)
  if (rpcError) throw rpcError
  if (error.code === 'ComputerOffline')
    throw new RpcError('ComputerOffline', '工作区文件所在电脑离线')
  if (error.code === 'DaemonTimeout') throw new RpcError('DaemonTimeout', '工作区文件响应超时')
  throw new RpcError('InvalidDaemonResponse', 'Daemon 返回了无效的工作区文件响应')
}

function invalidDaemonResponse(): never {
  throw new RpcError('InvalidDaemonResponse', 'Daemon 返回了无效的工作区文件响应')
}

/** 只有 daemon 明确声明 Accept-Ranges: bytes 才向客户端声明能力。 */
function daemonAcceptsRanges(response: Response): boolean {
  return (response.headers.get('accept-ranges') ?? '').trim().toLowerCase() === 'bytes'
}

async function cancelBody(response: Response): Promise<void> {
  await response.body?.cancel().catch(() => undefined)
}

async function daemonRead(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
  params: Record<string, unknown>,
  signal: AbortSignal | undefined,
): Promise<Response> {
  try {
    return await ctx.deps.daemonClient.stream(
      computerId,
      'workfile/read',
      params,
      ctx.requestId,
      signal,
    )
  } catch (error) {
    mapDaemonReadError(error)
  }
}

interface WorkfileProbe {
  total: number
  sample: Uint8Array
  acceptRanges: boolean
}

/**
 * 元数据探测：一次有界 range 读拿 total + 能力 + MIME 样本（已知扩展名只读 1B，未知 ≤8000B）。
 *
 * 响应体读取按合同封顶，避免错误 daemon 忽略 range 返回整段时把大文件读进内存：
 * 只接受 206（Content-Range: bytes 0-(n-1)/total、n <= sampleBytes、Content-Length === n）
 * 或 200 空（size == 0）；读时强制封顶，超出即 cancel + InvalidDaemonResponse。
 */
async function probeWorkfile(
  ctx: Parameters<RpcHandler>[0],
  computerId: number,
  canonicalPath: string,
  sampleBytes: number,
  signal: AbortSignal | undefined,
): Promise<WorkfileProbe> {
  const response = await daemonRead(
    ctx,
    computerId,
    { canonicalPath, range: { start: 0, end: sampleBytes - 1 } },
    signal,
  )
  const acceptRanges = daemonAcceptsRanges(response)
  const sizeHeader = response.headers.get('content-length')

  if (response.status === 200) {
    if (sizeHeader !== null && Number(sizeHeader) === 0) {
      await cancelBody(response)
      return { total: 0, sample: new Uint8Array(0), acceptRanges }
    }
    await cancelBody(response)
    invalidDaemonResponse()
  }
  if (response.status !== 206) {
    await cancelBody(response)
    invalidDaemonResponse()
  }

  const contentRange = response.headers.get('content-range')
  const match = contentRange ? /^bytes 0-(\d+)\/(\d+)$/.exec(contentRange.trim()) : null
  if (!match) {
    await cancelBody(response)
    invalidDaemonResponse()
  }
  const last = Number(match![1])
  const total = Number(match![2])
  const sampleLength = last + 1
  if (
    !Number.isSafeInteger(last) ||
    !Number.isSafeInteger(total) ||
    sampleLength < 1 ||
    sampleLength > sampleBytes ||
    total < sampleLength
  ) {
    await cancelBody(response)
    invalidDaemonResponse()
  }
  if (sizeHeader !== null && Number(sizeHeader) !== sampleLength) {
    await cancelBody(response)
    invalidDaemonResponse()
  }

  return { total, sample: await readBoundedBody(response, sampleLength), acceptRanges }
}

/** 读满恰好 expected 字节并确认没有多余字节；任何偏差都 cancel + InvalidDaemonResponse。 */
async function readBoundedBody(response: Response, expected: number): Promise<Uint8Array> {
  if (!response.body) invalidDaemonResponse()
  const reader = response.body.getReader()
  const cap = Math.min(expected, PROBE_READ_CAP)
  const chunks: Uint8Array[] = []
  let received = 0
  try {
    while (received < cap) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.length > cap - received) {
        await reader.cancel().catch(() => undefined)
        invalidDaemonResponse()
      }
      chunks.push(value)
      received += value.length
    }
    if (received !== expected) {
      await reader.cancel().catch(() => undefined)
      invalidDaemonResponse()
    }
    const extra = await reader.read()
    if (!extra.done) {
      await reader.cancel().catch(() => undefined)
      invalidDaemonResponse()
    }
  } catch (error) {
    await reader.cancel(error instanceof Error ? error : undefined).catch(() => undefined)
    throw error
  }
  const sample = new Uint8Array(received)
  let offset = 0
  for (const chunk of chunks) {
    sample.set(chunk, offset)
    offset += chunk.length
  }
  return sample
}

/** 无 Range / 忽略 Range 时交付整段：校验长度、透传流，并按需从流头取样判 MIME。 */
async function deliverFullWorkfile(
  response: Response,
  filename: string,
  mediaTypeOverride?: string,
): Promise<BinaryResult> {
  const sizeHeader = response.headers.get('content-length')
  const sizeBytes = Number(sizeHeader)
  if (!response.body || sizeHeader === null || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) {
    await cancelBody(response)
    throw new RpcError('InvalidDaemonResponse', 'Daemon 返回了无效的工作区文件响应头')
  }
  const acceptRanges = daemonAcceptsRanges(response)
  const base = {
    kind: 'binary' as const,
    sizeBytes,
    filename,
    ...(acceptRanges ? { acceptRanges: true } : {}),
  }
  if (mediaTypeOverride) return { ...base, mediaType: mediaTypeOverride, stream: response.body }
  const known = resolveKnownContentType(filename)
  if (known) return { ...base, mediaType: known, stream: response.body }
  const { sample, stream } = await probeStreamForMime(response.body)
  return { ...base, mediaType: await resolveSampleContentType(filename, sample), stream }
}

function prependBufferedStream(
  buffered: Uint8Array[],
  reader: NodeReadableStreamDefaultReader<Uint8Array>,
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

/**
 * MIME 只检查前 8000 bytes；为取得样本最多预读一个上游 chunk（读取按 chunk
 * 粒度有界、不为 MIME 读满全文件），未检查的 chunk 尾部原样进入交付流。
 */
async function probeStreamForMime(
  body: ReadableStream<Uint8Array>,
): Promise<{ sample: Uint8Array; stream: ReadableStream<Uint8Array> }> {
  const reader = body.getReader()
  const probeChunks: Uint8Array[] = []
  const deliverHead: Uint8Array[] = []
  let probedBytes = 0
  let upstreamDone = false
  try {
    while (probedBytes < WORKFILE_PROBE_LIMIT_BYTES) {
      const { done, value } = await reader.read()
      if (done) {
        upstreamDone = true
        break
      }
      const remaining = WORKFILE_PROBE_LIMIT_BYTES - probedBytes
      if (value.length <= remaining) {
        probeChunks.push(value)
        probedBytes += value.length
      } else {
        probeChunks.push(value.subarray(0, remaining))
        deliverHead.push(value.subarray(remaining))
        probedBytes = WORKFILE_PROBE_LIMIT_BYTES
        break
      }
    }
  } catch (error) {
    await reader.cancel(error instanceof Error ? error : undefined).catch(() => undefined)
    mapDaemonReadError(error)
  }
  const sample = new Uint8Array(probedBytes)
  let filled = 0
  for (const chunk of probeChunks) {
    sample.set(chunk, filled)
    filled += chunk.length
  }
  return {
    sample,
    stream: prependBufferedStream([...probeChunks, ...deliverHead], reader, upstreamDone),
  }
}

export interface ReadWorkfileOptions {
  signal?: AbortSignal
  /** 单段 Range 请求头；HEAD 不处理 Range。 */
  rangeHeader?: string | undefined
  /** HEAD 只取元数据（有界探测），不开正文流。 */
  head?: boolean
}

export async function readWorkfileBinary(
  ctx: Parameters<RpcHandler>[0],
  value: string,
  actor: RepoReadActor,
  options: ReadWorkfileOptions = {},
): Promise<BinaryResult> {
  const location = parseWorkfileRef(value)
  const [row] = await ctx.deps.db.orm
    .select({
      workfile: workfiles,
      computerToken: computers.computerToken,
      deletedAt: computers.deletedAt,
      ownerUserId: computers.ownerUserId,
    })
    .from(workfiles)
    .leftJoin(computers, eq(computers.id, workfiles.computerId))
    .where(eq(workfiles.id, location.id))
  if (!row) throw new RpcError('ObjectNotFound', '工作区文件不存在')
  // 归属先于 ref 元数据/离线态：非成员不借 409/503 差异探知他人 workfile。
  await assertWorkfileReadable(
    ctx.deps.db.orm,
    { ownerUserId: row.ownerUserId, sourceTaskId: row.workfile.sourceTaskId },
    actor,
  )
  if (!workfileLocationMatches(row.workfile, location))
    throw new RpcError('WorkfileReferenceMismatch', '工作区文件引用与元数据不一致')
  if (row.deletedAt !== null || !row.computerToken)
    throw new RpcError('ComputerOffline', '工作区文件所在电脑离线')

  const filename = row.workfile.filename
  const known = resolveKnownContentType(filename)
  const sampleBytes = known ? 1 : WORKFILE_PROBE_LIMIT_BYTES

  if (options.head) {
    const probe = await probeWorkfile(
      ctx,
      row.workfile.computerId,
      row.workfile.canonicalPath,
      sampleBytes,
      options.signal,
    )
    const mediaType = known ?? (await resolveSampleContentType(filename, probe.sample))
    return {
      kind: 'binary',
      stream: emptyBinaryStream(),
      sizeBytes: probe.total,
      filename,
      mediaType,
      ...(probe.acceptRanges ? { acceptRanges: true } : {}),
    }
  }

  if (!options.rangeHeader) {
    const response = await daemonRead(
      ctx,
      row.workfile.computerId,
      { canonicalPath: row.workfile.canonicalPath },
      options.signal,
    )
    return deliverFullWorkfile(response, filename)
  }

  const probe = await probeWorkfile(
    ctx,
    row.workfile.computerId,
    row.workfile.canonicalPath,
    sampleBytes,
    options.signal,
  )
  const mediaType = known ?? (await resolveSampleContentType(filename, probe.sample))
  const parsed = parseByteRange(options.rangeHeader, probe.total)

  if (parsed === null) {
    const response = await daemonRead(
      ctx,
      row.workfile.computerId,
      { canonicalPath: row.workfile.canonicalPath },
      options.signal,
    )
    return deliverFullWorkfile(response, filename, mediaType)
  }
  if (parsed.kind === 'unsatisfiable') {
    return {
      kind: 'binary',
      stream: emptyBinaryStream(),
      sizeBytes: 0,
      filename,
      mediaType,
      ...(probe.acceptRanges ? { acceptRanges: true } : {}),
      rangeNotSatisfiable: { total: probe.total },
    }
  }

  const response = await daemonRead(
    ctx,
    row.workfile.computerId,
    {
      canonicalPath: row.workfile.canonicalPath,
      range: { start: parsed.start, end: parsed.end },
    },
    options.signal,
  )
  const acceptRanges = daemonAcceptsRanges(response)

  if (response.status === 200) {
    // 探测后文件缩到 start 以下：窗口不可满足，Server 按 RFC 回 416 + bytes */当前 size。
    const currentHeader = response.headers.get('content-length')
    const currentTotal = Number(currentHeader)
    await cancelBody(response)
    if (currentHeader === null || !Number.isSafeInteger(currentTotal) || currentTotal < 0)
      invalidDaemonResponse()
    return {
      kind: 'binary',
      stream: emptyBinaryStream(),
      sizeBytes: 0,
      filename,
      mediaType,
      ...(acceptRanges ? { acceptRanges: true } : {}),
      rangeNotSatisfiable: { total: currentTotal },
    }
  }
  if (response.status !== 206) {
    await cancelBody(response)
    invalidDaemonResponse()
  }
  const contentRange = response.headers.get('content-range')
  const sizeHeader = response.headers.get('content-length')
  const sizeBytes = Number(sizeHeader)
  if (
    !response.body ||
    !contentRange ||
    sizeHeader === null ||
    !Number.isSafeInteger(sizeBytes) ||
    sizeBytes <= 0
  ) {
    await cancelBody(response)
    invalidDaemonResponse()
  }
  return {
    kind: 'binary',
    stream: response.body,
    sizeBytes,
    filename,
    mediaType,
    contentRange,
    ...(acceptRanges ? { acceptRanges: true } : {}),
  }
}
