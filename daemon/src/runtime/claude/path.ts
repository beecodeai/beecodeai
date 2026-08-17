import { resolveExternalProduct } from '../external-product'

/** Resolve the external Claude Code product from the user login shell PATH. */
export async function findClaudeCodePath(): Promise<string | undefined> {
  return (await resolveExternalProduct('claude'))?.executable
}
