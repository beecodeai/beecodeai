import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

/** Read the external OpenCode product version through the user login shell. */
export async function getOpenCodeVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('opencode'))?.version)
}
