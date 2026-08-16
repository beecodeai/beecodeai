import { resolveExternalProduct } from '../external-product'

/** Read the external OpenCode V2 product version through the user login shell. */
export async function getOpenCodeVersion(): Promise<string | undefined> {
  return (await resolveExternalProduct('opencode'))?.version
}
