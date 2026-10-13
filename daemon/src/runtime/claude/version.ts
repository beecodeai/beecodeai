import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

/** Return the installed external Claude Code product version. */
export async function getClaudeVersion(): Promise<string | undefined> {
  // resolveExternalProduct 已在 Windows 上把 .cmd shim 交给 ComSpec 启动并解析出 --version 原文；
  // 不要再拿它的 executable 交给 execFile 二次探测，否则 .cmd 会抛 EINVAL。
  const product = await resolveExternalProduct('claude')
  if (!product) return undefined
  return extractSemver(product.version)
}
