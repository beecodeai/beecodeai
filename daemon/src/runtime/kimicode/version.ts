import { resolveExternalProduct } from '../external-product'

export async function getKimiVersion(): Promise<string | undefined> {
  return (await resolveExternalProduct('kimi'))?.version
}
