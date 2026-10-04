import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

export async function getCodexVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('codex'))?.version)
}
