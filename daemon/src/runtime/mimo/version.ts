import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

/** Read the external MiMo Code product version through the user login shell. */
export async function getMimoVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('mimo'))?.version)
}
