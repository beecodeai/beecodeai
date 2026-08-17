import { resolveExternalProduct } from '../external-product'

/** Read the external MiMo Code product version through the user login shell. */
export async function getMimoVersion(): Promise<string | undefined> {
  return (await resolveExternalProduct('mimo'))?.version
}
