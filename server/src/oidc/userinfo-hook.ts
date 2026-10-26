import type { ServerResponse } from 'node:http'

/**
 * 在 /oauth/userinfo 的 200 JSON 响应上取 sub（本地 users.id），响应写回后触发回调。
 *
 * oidc-provider v9 只有 userinfo.error 事件，没有 userinfo.success 事件；Gitea 在拿到
 * userinfo 后才建号，所以这里只负责「响应已被 Gitea 收到」这一事实，账号是否已建好由
 * syncSelf 的 1s / 3s 重试覆盖。
 *
 * 只包装 GET /oauth/userinfo，字节原样透传，不改 status / header；401、非 JSON、非数字 sub
 * 一律不触发。
 */
export function onUserinfoResponse(res: ServerResponse, onSub: (userId: number) => void): void {
  const chunks: Buffer[] = []
  const originalEnd = res.end.bind(res)

  const push = (chunk: unknown, encoding?: BufferEncoding): void => {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk, encoding ?? 'utf8'))
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk)
    else if (chunk instanceof Uint8Array) chunks.push(Buffer.from(chunk))
  }

  res.write = ((chunk: unknown, encoding?: unknown, callback?: unknown) => {
    push(chunk, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined)
    if (typeof encoding === 'function') (encoding as () => void)()
    else if (typeof callback === 'function') (callback as () => void)()
    return true
  }) as typeof res.write

  res.end = ((chunk?: unknown, encoding?: unknown, callback?: unknown) => {
    const chunkValue = typeof chunk === 'function' ? undefined : chunk
    const chunkCallback = typeof chunk === 'function' ? (chunk as () => void) : undefined
    push(chunkValue, typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined)
    const body = Buffer.concat(chunks)
    const sub = res.statusCode === 200 ? parseSub(body) : null
    const encodingValue = typeof encoding === 'string' ? (encoding as BufferEncoding) : undefined
    const callbackValue =
      typeof encoding === 'function'
        ? (encoding as () => void)
        : typeof callback === 'function'
          ? (callback as () => void)
          : chunkCallback
    const result =
      encodingValue !== undefined
        ? originalEnd(body, encodingValue, callbackValue)
        : callbackValue !== undefined
          ? originalEnd(body, callbackValue)
          : originalEnd(body)
    if (sub !== null) {
      try {
        onSub(sub)
      } catch (error) {
        console.error('[oidc] userinfo 回调失败', error)
      }
    }
    return result
  }) as typeof res.end
}

function parseSub(body: Buffer): number | null {
  try {
    const parsed = JSON.parse(body.toString('utf8')) as { sub?: unknown }
    if (typeof parsed.sub !== 'string' || !/^[1-9][0-9]*$/.test(parsed.sub)) return null
    const id = Number(parsed.sub)
    return Number.isSafeInteger(id) && id > 0 ? id : null
  } catch {
    return null
  }
}
