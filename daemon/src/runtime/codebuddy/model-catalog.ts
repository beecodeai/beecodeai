import { readFileSync } from 'node:fs'
import { join } from 'node:path'

export interface CodeBuddyAvailableModel {
  modelId: string
  name?: string
  description?: string
}

export interface CodeBuddyModelListSession {
  getAvailableModels(): Promise<CodeBuddyAvailableModel[]>
}

export interface CodeBuddyCatalogSyncOptions {
  pollIntervalMs?: number
  maxWaitMs?: number
}

export interface SettledCodeBuddyModels {
  models: CodeBuddyAvailableModel[]
  /**
   * Whether the list may be cached.
   *
   * False when the list can still be the CLI's bundled (pre-sync) catalog: the
   * CLI keeps reading that catalog from its config cache until its background
   * product-config refresh writes the account catalog back. Caching it would
   * pin the wrong list for the whole cache TTL, and closing the session early
   * aborts that refresh, so the CLI alone would never repair it.
   */
  cacheable: boolean
}

const DEFAULT_POLL_INTERVAL_MS = 500
const DEFAULT_MAX_WAIT_MS = 10_000

/**
 * Reads the CodeBuddy model catalog after the CLI's product configuration settles.
 *
 * The SDK's `get_available_models` control request returns the CLI's initialize
 * snapshot. On npm installs that snapshot starts with the CLI's bundled
 * `product.internal.json` / `product.json` catalog and only switches to the
 * account's catalog after the CLI syncs its product configuration. The CLI's
 * refresh runs in the background and stops when the session closes, so a reader
 * that returns after one read leaves the on-disk cache (and every later read)
 * on the bundled catalog. Native installs have no npm package root and their
 * catalog is already the site catalog, so they are read once.
 *
 * npm installs: compare the first read with the bundled fallback catalogs.
 * - readable fallback + first read equals it → poll until the list changes away
 *   from the fallback and is stable;
 * - readable fallback + first read differs → already synced, return it;
 * - unreadable/changed fallback files → poll until the list changes from the
 *   first read (default to "may not be synced", never silently trust it).
 *
 * The 10s upper bound matches the CLI's own `--help` wait for `getModels()`.
 */
export async function readSettledCodeBuddyModels(
  session: CodeBuddyModelListSession,
  packageRoot: string | undefined,
  options: CodeBuddyCatalogSyncOptions = {},
): Promise<SettledCodeBuddyModels> {
  const first = await session.getAvailableModels()
  if (!packageRoot || first.length === 0) return { models: first, cacheable: true }

  const fallbacks = readBundledCliCatalogs(packageRoot)
  if (fallbacks.length > 0 && !fallbacks.some((ids) => isSameModelSet(first, ids))) {
    return { models: first, cacheable: true }
  }

  const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS
  const isSettled =
    fallbacks.length > 0
      ? (models: CodeBuddyAvailableModel[]) => !fallbacks.some((ids) => isSameModelSet(models, ids))
      : (models: CodeBuddyAvailableModel[]) => !isSameModelList(models, first)

  const models = await pollForSettled(session, first, isSettled, pollIntervalMs, maxWaitMs)
  const stillPreSync =
    fallbacks.length > 0
      ? fallbacks.some((ids) => isSameModelSet(models, ids))
      : isSameModelList(models, first)
  return { models, cacheable: models.length > 0 && !stillPreSync }
}

async function pollForSettled(
  session: CodeBuddyModelListSession,
  first: CodeBuddyAvailableModel[],
  isSettled: (models: CodeBuddyAvailableModel[]) => boolean,
  pollIntervalMs: number,
  maxWaitMs: number,
): Promise<CodeBuddyAvailableModel[]> {
  const deadline = Date.now() + maxWaitMs
  let latest = first
  while (Date.now() < deadline) {
    await sleep(pollIntervalMs)
    const next = await session.getAvailableModels()
    latest = next
    if (!isSettled(next)) continue
    await sleep(pollIntervalMs)
    const confirmed = await session.getAvailableModels()
    latest = confirmed
    if (isSettled(confirmed) && isSameModelList(confirmed, next)) return confirmed
  }
  return latest
}

/** Reads the catalogs bundled with an npm CodeBuddy install (the pre-sync lists). */
function readBundledCliCatalogs(packageRoot: string): Array<Set<string>> {
  const catalogs: Array<Set<string>> = []
  for (const file of ['product.internal.json', 'product.json']) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(packageRoot, file), 'utf8'))
      if (!isRecord(parsed) || !Array.isArray(parsed.agents)) continue
      const cli = parsed.agents.find((agent) => isRecord(agent) && agent.name === 'cli')
      if (!isRecord(cli) || !Array.isArray(cli.models)) continue
      const ids = cli.models.filter((model): model is string => typeof model === 'string')
      if (ids.length > 0) catalogs.push(new Set(ids))
    } catch {
      // Unreadable or changed bundled format: the caller defaults to waiting.
    }
  }
  return catalogs
}

function isSameModelSet(models: CodeBuddyAvailableModel[], ids: Set<string>): boolean {
  if (models.length !== ids.size) return false
  return models.every((model) => ids.has(model.modelId))
}

function isSameModelList(
  models: CodeBuddyAvailableModel[],
  other: CodeBuddyAvailableModel[],
): boolean {
  if (models.length !== other.length) return false
  const ids = new Set(other.map((model) => model.modelId))
  return models.every((model) => ids.has(model.modelId))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}
