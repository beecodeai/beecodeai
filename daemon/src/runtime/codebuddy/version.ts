import { resolveExternalProduct } from '../external-product'
import { extractSemver } from '../version-utils'

/** Read the user-installed CodeBuddy executable version through login PATH discovery. */
export async function getCodeBuddyVersion(): Promise<string | undefined> {
  return extractSemver((await resolveExternalProduct('codebuddy'))?.version)
}
