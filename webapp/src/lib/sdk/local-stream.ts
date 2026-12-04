/**
 * 本机画面流（fMP4）的取流入口。
 *
 * 流地址由 App 插件的 startViewer 返回（带一次性票据），不是 Server RPC；
 * 页面只通过这里拿流，避免在组件里散落直连本机的 fetch。
 */
export async function openLocalStream(
  url: string,
  signal: AbortSignal,
): Promise<ReadableStreamDefaultReader<Uint8Array>> {
  const response = await fetch(url, { signal, cache: 'no-store' })
  if (!response.ok || !response.body) throw new Error('stream ' + response.status)
  return response.body.getReader()
}
