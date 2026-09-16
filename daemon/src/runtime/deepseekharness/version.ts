import { type ExternalProduct, resolveExternalProduct } from '../external-product'
import { isDeepSeekHarnessNodeVersionSupported } from './compatibility'

export interface ResolvedDeepSeekHarnessProduct extends ExternalProduct {
  nodeExecutable: string
}

/**
 * Resolve the installed DeepSeek Harness executable and a compatible Node.
 *
 * There is intentionally no minimum-DSH-version gate: the daemon and its
 * bundled runtime are upgraded together as one deployment, and the app plugin
 * declares its own required capabilities at boot (fail-loud). Only the Node
 * environment stays a hard requirement.
 */
export async function resolveDeepSeekHarnessProduct(
  resolvedEnv?: Readonly<Record<string, string>>,
): Promise<ResolvedDeepSeekHarnessProduct | undefined> {
  const product = await resolveExternalProduct('dsh', { resolvedEnv })
  if (!product) return undefined
  const node = await resolveExternalProduct('node', { resolvedEnv })
  if (!node || !isDeepSeekHarnessNodeVersionSupported(node.version)) {
    throw new Error(
      'DeepSeek Harness requires Node.js ^22.19 or >=24; current version is ' +
        (node?.version ?? 'unavailable'),
    )
  }
  return { ...product, nodeExecutable: node.executable }
}

export async function getDeepSeekHarnessVersion(): Promise<string | undefined> {
  return (await resolveDeepSeekHarnessProduct())?.version
}
