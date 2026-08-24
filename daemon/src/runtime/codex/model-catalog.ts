import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const CATALOG_CACHE_TTL_MS = 24 * 60 * 60 * 1000
const CATALOG_COMMAND_TIMEOUT_MS = 15_000
const CATALOG_COMMAND_MAX_BUFFER = 10 * 1024 * 1024

export interface CodexModelCatalogEntry {
  slug: string
  context_window?: number
  max_context_window?: number
  effective_context_window_percent?: number
  [key: string]: unknown
}

export interface CodexBundledCatalog {
  models: readonly CodexModelCatalogEntry[]
}

export type CodexBundledCatalogLoader = () => Promise<CodexBundledCatalog>
export type CodexBundledCatalogCommand = () => Promise<{ stdout: string }>

export function parseCodexBundledCatalog(stdout: string): CodexBundledCatalog {
  let parsed: unknown
  try {
    parsed = JSON.parse(stdout)
  } catch (cause) {
    throw new Error('Codex bundled catalog returned invalid JSON', { cause })
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    !Array.isArray((parsed as { models?: unknown }).models)
  ) {
    throw new Error('Codex bundled catalog must contain a models array')
  }

  const models = (parsed as { models: unknown[] }).models
  if (models.length === 0) throw new Error('Codex bundled catalog models array must not be empty')
  const slugs = new Set<string>()
  for (const model of models) {
    if (
      !model ||
      typeof model !== 'object' ||
      typeof (model as { slug?: unknown }).slug !== 'string'
    ) {
      throw new Error('Codex bundled catalog contains a model without a string slug')
    }
    const slug = (model as { slug: string }).slug.trim()
    if (!slug) throw new Error('Codex bundled catalog contains a model with an empty slug')
    if (slugs.has(slug))
      throw new Error(`Codex bundled catalog contains duplicate model slug: ${slug}`)
    slugs.add(slug)
  }
  return { models: models as CodexModelCatalogEntry[] }
}

export class CodexBundledCatalogCache {
  #catalog: CodexBundledCatalog | undefined
  #fetchedAt = 0
  #inFlight: Promise<CodexBundledCatalog> | undefined
  readonly #loadCatalog: CodexBundledCatalogLoader
  readonly #options: { now?: () => number; ttlMs?: number }

  constructor(
    loadCatalog: CodexBundledCatalogLoader,
    options: { now?: () => number; ttlMs?: number } = {},
  ) {
    this.#loadCatalog = loadCatalog
    this.#options = options
  }

  async find(slug: string): Promise<CodexModelCatalogEntry | undefined> {
    return (await this.get()).models.find((model) => model.slug === slug)
  }

  async get(): Promise<CodexBundledCatalog> {
    if (this.#catalog && this.#now() - this.#fetchedAt < this.#ttlMs()) return this.#catalog
    if (!this.#inFlight) {
      const inFlight = this.#loadCatalog().then((catalog) => {
        this.#catalog = catalog
        this.#fetchedAt = this.#now()
        return catalog
      })
      this.#inFlight = inFlight
      void inFlight
        .finally(() => {
          if (this.#inFlight === inFlight) this.#inFlight = undefined
        })
        .catch(() => undefined)
    }
    return await this.#inFlight
  }

  #now(): number {
    return this.#options.now?.() ?? Date.now()
  }

  #ttlMs(): number {
    return this.#options.ttlMs ?? CATALOG_CACHE_TTL_MS
  }
}

async function executeCodexBundledCatalogCommand(
  executable: string,
  prefixArgs: readonly string[],
): Promise<{ stdout: string }> {
  const execute = promisify(execFile)
  return await execute(executable, [...prefixArgs, 'debug', 'models', '--bundled'], {
    timeout: CATALOG_COMMAND_TIMEOUT_MS,
    maxBuffer: CATALOG_COMMAND_MAX_BUFFER,
    encoding: 'utf8',
  })
}

export async function loadCodexBundledCatalog(
  execute: CodexBundledCatalogCommand,
): Promise<CodexBundledCatalog> {
  let stdout: string
  try {
    ;({ stdout } = await execute())
  } catch (cause) {
    throw new Error(
      `Codex bundled catalog command failed: codex debug models --bundled (${formatCommandFailure(cause)})`,
      { cause },
    )
  }
  try {
    return parseCodexBundledCatalog(stdout)
  } catch (cause) {
    throw new Error(
      'Codex bundled catalog output validation failed: codex debug models --bundled',
      {
        cause,
      },
    )
  }
}

function formatCommandFailure(cause: unknown): string {
  if (!cause || typeof cause !== 'object') return `error=${String(cause)}`
  const error = cause as { code?: unknown; signal?: unknown; stderr?: unknown; killed?: unknown }
  const facts: string[] = []
  if (typeof error.code === 'number') facts.push(`exit code ${error.code}`)
  else if (typeof error.code === 'string') facts.push(`error code ${error.code}`)
  if (error.signal !== undefined) facts.push(`signal ${String(error.signal)}`)
  if (error.killed === true) facts.push('killed')
  if (error.killed === true) facts.push(`configured timeout ${CATALOG_COMMAND_TIMEOUT_MS}ms`)
  if (typeof error.stderr === 'string' && error.stderr.trim()) {
    facts.push(`stderr ${JSON.stringify(error.stderr.trim())}`)
  }
  return facts.join(', ') || `error=${String(cause)}`
}

const codexBundledCatalogCaches = new Map<string, CodexBundledCatalogCache>()

export async function getCodexBundledModel(
  slug: string,
  executable: string,
  prefixArgs: readonly string[] = [],
): Promise<CodexModelCatalogEntry | undefined> {
  const cacheKey = JSON.stringify([executable, prefixArgs])
  let cache = codexBundledCatalogCaches.get(cacheKey)
  if (!cache) {
    cache = new CodexBundledCatalogCache(() =>
      loadCodexBundledCatalog(() => executeCodexBundledCatalogCommand(executable, prefixArgs)),
    )
    codexBundledCatalogCaches.set(cacheKey, cache)
  }
  return await cache.find(slug)
}
