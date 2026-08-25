import { RpcError } from './errors.js'
import { jsonResponse, serializeJson } from './json-response.js'
import { mapPostgresError } from './postgres-errors.js'

export function jsonResult(
  body: unknown,
  status: number,
  requestId: string,
  headers?: Headers | Record<string, string>,
) {
  const serialized = serializeJson(body)
  const responseHeaders = new Headers(headers)
  responseHeaders.set('x-request-id', requestId)
  return {
    ...serialized,
    response: jsonResponse(serialized, { status, headers: responseHeaders }),
  }
}

export async function readJsonRequest(request: Request): Promise<{
  params: Record<string, unknown>
  reqBytes: number
}> {
  const text = await request.text()
  const reqBytes = Buffer.byteLength(text, 'utf8')
  let params: Record<string, unknown>
  try {
    params = JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new JsonRequestParseError(reqBytes)
  }
  return { params, reqBytes }
}

export class JsonRequestParseError extends Error {
  constructor(readonly reqBytes: number) {
    super('JSON parse failed')
  }
}

export function requestBytes(request: Request): number {
  const raw = request.headers.get('x-beecodeai-request-bytes')
  const bytes = raw === null ? 0 : Number(raw)
  return Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0
}

export function publicRpcError(error: unknown, requestId: string, path: string): RpcError {
  const mapped = mapPostgresError(error)
  if (!(mapped instanceof RpcError)) {
    console.error(`[http] rid=${requestId} path=${path} internal error`, mapped)
    return new RpcError('InternalError', 'Internal error')
  }
  if (mapped.code !== 'InternalError') return mapped
  console.error(`[http] rid=${requestId} path=${path} internal error`, mapped)
  return new RpcError('InternalError', 'Internal error', mapped.data)
}
