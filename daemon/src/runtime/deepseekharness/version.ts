import { type ExternalProduct, resolveExternalProduct } from '../external-product'
import { isDeepSeekHarnessNodeVersionSupported } from './compatibility'

const MINIMUM_DSH_VERSION = '0.1.2-rc.1'

export interface ResolvedDeepSeekHarnessProduct extends ExternalProduct {
  nodeExecutable: string
}

export function isDeepSeekHarnessVersionSupported(value: string): boolean {
  const actual = parseVersion(value)
  const minimum = parseVersion(MINIMUM_DSH_VERSION)
  if (!actual || !minimum) return false
  for (let index = 0; index < 3; index++) {
    if (actual.numbers[index] !== minimum.numbers[index]) {
      return actual.numbers[index]! > minimum.numbers[index]!
    }
  }
  if (!actual.prerelease) return true
  if (!minimum.prerelease) return false
  return comparePrerelease(actual.prerelease, minimum.prerelease) >= 0
}

export async function resolveDeepSeekHarnessProduct(
  resolvedEnv?: Readonly<Record<string, string>>,
): Promise<ResolvedDeepSeekHarnessProduct | undefined> {
  const product = await resolveExternalProduct('dsh', { resolvedEnv })
  if (!product) return undefined
  if (!isDeepSeekHarnessVersionSupported(product.version)) {
    throw new Error(
      `DeepSeek Harness ${product.version} is unsupported; version >=${MINIMUM_DSH_VERSION} is required`,
    )
  }
  const node = await resolveExternalProduct('node', { resolvedEnv })
  if (!node || !isDeepSeekHarnessNodeVersionSupported(node.version)) {
    throw new Error(
      `DeepSeek Harness requires Node.js ^22.19 or >=24; current version is ${node?.version ?? 'unavailable'}`,
    )
  }
  return { ...product, nodeExecutable: node.executable }
}

export async function getDeepSeekHarnessVersion(): Promise<string | undefined> {
  return (await resolveDeepSeekHarnessProduct())?.version
}

function parseVersion(
  value: string,
): { numbers: [number, number, number]; prerelease?: string[] } | undefined {
  const match = /(?:^|\s|v)(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/u.exec(value)
  if (!match) return undefined
  return {
    numbers: [Number(match[1]), Number(match[2]), Number(match[3])],
    ...(match[4] ? { prerelease: match[4].split('.') } : {}),
  }
}

function comparePrerelease(left: string[], right: string[]): number {
  const length = Math.max(left.length, right.length)
  for (let index = 0; index < length; index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined) return -1
    if (b === undefined) return 1
    if (a === b) continue
    const aNumber = /^\d+$/u.test(a) ? Number(a) : undefined
    const bNumber = /^\d+$/u.test(b) ? Number(b) : undefined
    if (aNumber !== undefined && bNumber !== undefined) return aNumber > bNumber ? 1 : -1
    if (aNumber !== undefined) return -1
    if (bNumber !== undefined) return 1
    return a > b ? 1 : -1
  }
  return 0
}
