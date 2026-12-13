import { isLocalUrl, resolveInstallOrigin } from './request-origin.js'

/**
 * 解析部署配置里的可选访问地址（`BEECODEAI_SERVER_PUBLIC_URLS`）：
 * 逗号或空白分隔；只留 http(s)；归一为 origin；排除只对本机有效的地址；按出现顺序去重；无效项跳过。
 *
 * 配置地址归一为 origin；默认项直接用 `resolveInstallOrigin` 的结果（部署配置原值，只去掉末尾斜杠）。
 */
export function parsePublicUrls(raw: string | undefined): string[] {
  if (!raw) return []
  const urls: string[] = []
  for (const token of raw.split(/[\s,]+/)) {
    if (!token) continue
    let origin: string
    try {
      const url = new URL(token)
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      origin = url.origin
    } catch {
      continue
    }
    if (isLocalUrl(origin) || urls.includes(origin)) continue
    urls.push(origin)
  }
  return urls
}

/**
 * 安装地址清单：第一项是默认项——`resolveInstallOrigin` 的结果（优先非回环；部署本身只有回环地址时就是回环），
 * 其后是部署配置里的地址。配置地址已在启动时归一、去重、排除回环，这里只和默认项去重。
 */
export function resolveInstallAddresses(input: {
  requestOrigin: string | undefined
  internalUrl: string
  publicUrl: string
  configuredUrls: readonly string[]
}): string[] {
  const fallback = resolveInstallOrigin(input.requestOrigin, input.internalUrl, input.publicUrl)
  return [fallback, ...input.configuredUrls.filter((url) => url !== fallback)]
}
