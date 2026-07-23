import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MODEL_LIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const DISCOVERY_REQUEST_TIMEOUT_MS = 15_000

export interface CodexModelListEntry {
  id?: string
  model?: string
}

export interface CodexModelListPage {
  data?: readonly CodexModelListEntry[]
  nextCursor?: string | null
}

export type CodexModelListPageLoader = (cursor: string | undefined) => Promise<CodexModelListPage>
export type CodexModelNamesLoader = () => Promise<ReadonlySet<string>>

/** Collect every page because app-server may paginate account-visible models. */
export async function collectCodexModelNames(
  loadPage: CodexModelListPageLoader,
): Promise<ReadonlySet<string>> {
  const names = new Set<string>()
  const seenCursors = new Set<string>()
  let cursor: string | undefined

  for (;;) {
    const page = await loadPage(cursor)
    for (const entry of page.data ?? []) {
      const name = (entry.model ?? entry.id ?? '').trim()
      if (name) names.add(name)
    }

    const nextCursor = page.nextCursor?.trim()
    if (!nextCursor) return names
    if (seenCursors.has(nextCursor)) {
      throw new Error(`Codex model/list returned a repeated cursor: ${nextCursor}`)
    }
    seenCursors.add(nextCursor)
    cursor = nextCursor
  }
}

/**
 * In-process 24-hour model-list cache. Concurrent cache misses share one
 * discovery promise, and failed discoveries are deliberately not cached.
 */
export class CodexModelListCache {
  #models: ReadonlySet<string> | undefined
  #fetchedAt = 0
  #inFlight: Promise<ReadonlySet<string>> | undefined

  readonly #loadModels: CodexModelNamesLoader
  readonly #options: { now?: () => number; ttlMs?: number }

  constructor(
    loadModels: CodexModelNamesLoader,
    options: { now?: () => number; ttlMs?: number } = {},
  ) {
    this.#loadModels = loadModels
    this.#options = options
  }

  async has(model: string): Promise<boolean> {
    const names = await this.get()
    return names.has(model)
  }

  async get(): Promise<ReadonlySet<string>> {
    const now = this.#now()
    if (this.#models && now - this.#fetchedAt < this.#ttlMs()) return this.#models

    if (!this.#inFlight) {
      const inFlight = this.#loadModels().then((models) => {
        this.#models = new Set(models)
        this.#fetchedAt = this.#now()
        return this.#models
      })
      this.#inFlight = inFlight
      void inFlight.then(
        () => {
          if (this.#inFlight === inFlight) this.#inFlight = undefined
        },
        () => {
          if (this.#inFlight === inFlight) this.#inFlight = undefined
        },
      )
    }
    return await this.#inFlight
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  #ttlMs(): number {
    return this.#options.ttlMs ?? MODEL_LIST_CACHE_TTL_MS
  }
}

const codexModelListCache = new CodexModelListCache(discoverCodexModelNames)

/** Returns whether a clean model name is visible to the installed Codex app-server. */
export async function isCodexBuiltinModel(model: string): Promise<boolean> {
  return await codexModelListCache.has(model)
}

async function discoverCodexModelNames(): Promise<ReadonlySet<string>> {
  const sqliteHome = await mkdtemp(join(tmpdir(), 'beecodeai-codex-model-list-'))
  let client:
    | {
        close(): Promise<void>
        modelList(params: Record<string, unknown>): Promise<CodexModelListPage>
      }
    | undefined

  try {
    const { createClient } = await import('codex-app-server-client')
    client = await createClient({
      clientInfo: { name: 'beecodeai-daemon-model-list', version: '0.1.0' },
      cwd: process.cwd(),
      env: { ...process.env, CODEX_SQLITE_HOME: sqliteHome },
      args: ['app-server', '--listen', 'stdio://'],
      defaultRequestTimeoutMs: DISCOVERY_REQUEST_TIMEOUT_MS,
    })

    const appServer = client
    return await collectCodexModelNames(async (cursor) => {
      return await appServer.modelList({
        includeHidden: true,
        limit: 100,
        ...(cursor ? { cursor } : {}),
      })
    })
  } finally {
    await client?.close().catch((error: unknown) => {
      console.error('[codex:model-list] failed to close discovery client', error)
    })
    await rm(sqliteHome, { recursive: true, force: true }).catch((error: unknown) => {
      console.error('[codex:model-list] failed to clean discovery sqlite home', error)
    })
  }
}
