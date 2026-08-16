import { resolveExternalProduct } from '../external-product'

export async function getCodexVersion(): Promise<string | undefined> {
  const version = (await resolveExternalProduct('codex'))?.version
  return version?.match(/(\d+\.\d+\.\d+)/)?.[1] ?? version
}
