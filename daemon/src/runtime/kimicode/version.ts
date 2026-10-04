import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

export async function getKimiVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('kimi'))?.version)
}
