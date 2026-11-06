/**
 * WS 连接诊断日志：JSON stdout，风格与 request-logger 一致。
 *
 * 只记录连接/握手/RPC 的结构化元数据；**绝不记录 token**（token 在 subprotocol 里）。
 * requestId 由客户端在 WS URL query 传入，缺失时为 null（兼容旧客户端）。
 */

function emit(fields: Record<string, unknown>): void {
  console.log(JSON.stringify(fields))
}

export function logWsUpgradeIn(
  requestId: string | null,
  clientIp: string | null,
  path: string,
): void {
  emit({ level: 'info', ws: 'upgrade in', requestId, clientIp, path })
}

export function logWsUpgradeRejected(
  requestId: string | null,
  clientIp: string | null,
  reason: string,
): void {
  emit({ level: 'warn', ws: 'upgrade rejected', requestId, clientIp, result: 401, reason })
}

export function logWsAuthOut(
  requestId: string | null,
  result: 'ok' | 'fail',
  durationMs: number,
  ids: { userId?: number; authSessionId?: number } = {},
): void {
  emit({
    level: result === 'ok' ? 'info' : 'warn',
    ws: 'auth out',
    requestId,
    result,
    durationMs,
    ...(ids.userId !== undefined ? { userId: ids.userId } : {}),
    ...(ids.authSessionId !== undefined ? { authSessionId: ids.authSessionId } : {}),
  })
}

export function logWsHandshakeOut(
  requestId: string | null,
  result: 101 | 401,
  durationMs: number,
): void {
  emit({
    level: result === 101 ? 'info' : 'warn',
    ws: 'handshake out',
    requestId,
    result,
    durationMs,
  })
}

export function logWsClose(
  requestId: string | null,
  code: number,
  reason: string,
  durationMs: number,
  userId?: number,
): void {
  emit({
    level: 'info',
    ws: 'close',
    requestId,
    code,
    reason,
    durationMs,
    ...(userId !== undefined ? { userId } : {}),
  })
}

export function logWsRpc(
  requestId: string,
  connectionRequestId: string | null,
  type: string,
  targetId: number,
  result: string,
  durationMs: number,
): void {
  emit({
    level: result === 'ok' ? 'info' : 'warn',
    ws: 'rpc',
    requestId,
    connectionRequestId,
    type,
    targetId,
    result,
    durationMs,
  })
}

/** 全局事件判定/投递失败：fail-closed 丢弃这一条，不广播、不断连。 */
export function logWsGlobalEventSkipped(error: unknown): void {
  const detail = error as { message?: string; code?: string } | undefined
  emit({
    level: 'warn',
    ws: 'global event',
    result: 'skipped',
    message: detail?.message ?? String(error),
    ...(detail?.code === undefined ? {} : { code: detail.code }),
  })
}
