import { extractSemver } from '../version-utils'
import { openCodeSemver, resolveOpenCodeProduct } from './product'

/**
 * Read the installed OpenCode version (desktop bundled CLI or PATH CLI).
 *
 * 只接受 v2+；旧 v1 安装会抛出版本门槛错误，让 runtimeInfo 显示需升级而不是可用。
 */
export async function getOpenCodeVersion(): Promise<string | undefined> {
  const product = await resolveOpenCodeProduct()
  if (!product) return undefined
  return openCodeSemver(product) ?? extractSemver(product.version)
}
