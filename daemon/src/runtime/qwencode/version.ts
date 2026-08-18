import { resolveExternalProduct } from '../external-product'

/** Read the user-installed Qwen executable version through login PATH discovery. */
export async function getQwenVersion(): Promise<string | undefined> {
  return (await resolveExternalProduct('qwen'))?.version
}
