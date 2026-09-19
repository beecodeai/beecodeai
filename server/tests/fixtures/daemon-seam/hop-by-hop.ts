/** HTTP/2 禁止逐跳头；Daemon 侧 h2 server 回包前必须剥掉，但保留 content-length。 */
export const HOP_BY_HOP_HEADERS = [
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'host',
] as const

const HOP_BY_HOP = new Set<string>(HOP_BY_HOP_HEADERS)

export function stripHopByHopHeaders(headers: Headers): Headers {
  const out = new Headers()
  headers.forEach((value, name) => {
    if (!HOP_BY_HOP.has(name.toLowerCase())) out.append(name, value)
  })
  return out
}
