import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

/** Read the user-installed Qwen executable version through login PATH discovery. */
export async function getQwenVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('qwen'))?.version)
}
