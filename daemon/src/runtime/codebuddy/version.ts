import { resolveExternalProduct } from '../external-product'

/** Read the user-installed CodeBuddy executable version through login PATH discovery. */
export async function getCodeBuddyVersion(): Promise<string | undefined> {
  return (await resolveExternalProduct('codebuddy'))?.version
}
