import { type ExternalProduct, resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'
import {
  isDeepSeekHarnessNodeVersionSupported,
  isDeepSeekHarnessVersionSupported,
} from './compatibility'

export interface ResolvedDeepSeekHarnessProduct extends ExternalProduct {
  nodeExecutable: string
}

/**
 * Resolve the installed DeepSeek Harness executable and a compatible Node.
 *
 * 最低 dsh 版本为 0.2.0：0.2 起 acp profile 才提供 PTC runtime（ptc-runtime），
 * 且会话事件为 v4。dsh 由 `npm install -g @deepseek-ai/dsh@latest` 独立安装/升级，
 * 因此需要显式版本门；校验放在这里（会话启动与 runtimeInfo 两条路径共用，
 * 是启动链上最早拿到准确版本的位置）。
 */
export async function resolveDeepSeekHarnessProduct(
  resolvedEnv?: Readonly<Record<string, string>>,
): Promise<ResolvedDeepSeekHarnessProduct | undefined> {
  const product = await resolveExternalProduct('dsh', { resolvedEnv })
  if (!product) return undefined
  if (!isDeepSeekHarnessVersionSupported(product.version)) {
    throw new Error(
      `DeepSeek Harness 需要 0.2.0 或更高版本，当前版本为 ${product.version}，请先升级 dsh`,
    )
  }
  const node = await resolveExternalProduct('node', { resolvedEnv })
  if (!node || !isDeepSeekHarnessNodeVersionSupported(node.version)) {
    throw new Error(
      'DeepSeek Harness 需要 Node.js ^22.19 或 >=24，当前版本为 ' +
        (node?.version ?? '不可用') +
        '，请先升级 Node.js',
    )
  }
  return { ...product, nodeExecutable: node.executable }
}

export async function getDeepSeekHarnessVersion(): Promise<string | undefined> {
  return extractSemver((await resolveDeepSeekHarnessProduct())?.version)
}
