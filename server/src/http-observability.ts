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

/**
 * 电脑端返回数据异常的唯一用户可见文案。
 *
 * 不区分来源（JSON 解析失败 / 错误体非法 / 成功体不符合 schema / daemon 出站校验失败）：
 * 这些异常对用户是同一件事——电脑端的数据不对，升级电脑端后重试；
 * 原始 message 只进日志，供管理员定位。
 */
export const INVALID_DAEMON_RESPONSE_MESSAGE =
  '电脑端返回的数据异常，请升级电脑端后重试；仍然失败请联系管理员'

export function publicRpcError(error: unknown, requestId: string, path: string): RpcError {
  const mapped = mapPostgresError(error)
  if (!(mapped instanceof RpcError)) {
    console.error(`[http] rid=${requestId} path=${path} internal error`, mapped)
    return new RpcError('InternalError', '服务器内部错误，请稍后重试')
  }
  if (mapped.code === 'InvalidDaemonResponse') {
    // 原始 message（英文/daemon 细节）只进日志，界面统一给可执行文案。
    console.error(`[http] rid=${requestId} path=${path} invalid daemon response`, mapped)
    return new RpcError('InvalidDaemonResponse', INVALID_DAEMON_RESPONSE_MESSAGE, mapped.data)
  }
  if (mapped.code !== 'InternalError') return mapped
  console.error(`[http] rid=${requestId} path=${path} internal error`, mapped)
  return new RpcError('InternalError', '服务器内部错误，请稍后重试')
}
