/**
 * HTTP/2 禁止逐跳头。Daemon 侧 h2 server 回包前必须剥掉这些头，但保留 content-length。
 *
 * 与 Server 侧 createTunnelFetch 的出站处理保持同一份语义：隧道的两端只在
 * content-length / content-type / x-request-id 等端到端头上通信。
 */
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
