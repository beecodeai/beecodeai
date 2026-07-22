import { existsSync, readFileSync } from 'node:fs'
import { isAbsolute, join, normalize, relative } from 'node:path'

export const WORKDIR_CACHE_CONFIG_PATH = '.beecodeai/workdir-cache.json'

export type WorkdirCacheEntry = {
  id: string
  cwd: string
  command: string
  inputs: string[]
  inputCommands: string[]
  outputs: string[]
}

export type WorkdirCacheConfig = {
  version: 1
  entries: WorkdirCacheEntry[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`workdir-cache ${field} must be a non-empty string`)
  }
  return value
}

function requireStringArray(value: unknown, field: string): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`workdir-cache ${field} must be a non-empty string array`)
  }
  return value.map((item, index) => requireString(item, `${field}[${index}]`))
}

function assertSafeSlug(value: string, field: string): void {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(value)) {
    throw new Error(`workdir-cache ${field} must be a safe slug: ${value}`)
  }
}

function normalizeRelativePath(value: string, field: string, allowRepositoryRoot = false): string {
  if (value.includes('\0') || isAbsolute(value)) {
    throw new Error(`workdir-cache ${field} must be a relative path: ${value}`)
  }
  const normalized = normalize(value).replaceAll('\\', '/').replace(/\/+$/, '')
  if (
    (normalized === '.' && !(allowRepositoryRoot && value === '.')) ||
    normalized.startsWith('../') ||
    normalized === '..'
  ) {
    throw new Error(`workdir-cache ${field} must not escape cwd: ${value}`)
  }
  if (normalized.includes('*')) {
    throw new Error(`workdir-cache ${field} does not support glob paths: ${value}`)
  }
  return normalized
}

function assertUnique(values: string[], field: string): void {
  const seen = new Set<string>()
  for (const value of values) {
    if (seen.has(value)) throw new Error(`workdir-cache ${field} contains duplicate path: ${value}`)
    seen.add(value)
  }
}

function parseEntry(value: unknown, index: number): WorkdirCacheEntry {
  if (!isRecord(value)) throw new Error(`workdir-cache entries[${index}] must be an object`)

  const id = requireString(value.id, `entries[${index}].id`)
  assertSafeSlug(id, `entries[${index}].id`)
  const cwd = normalizeRelativePath(
    requireString(value.cwd, `entries[${index}].cwd`),
    `entries[${index}].cwd`,
    true,
  )
  const command = requireString(value.command, `entries[${index}].command`)
  const inputs = requireStringArray(value.inputs, `entries[${index}].inputs`).map(
    (input, inputIndex) => normalizeRelativePath(input, `entries[${index}].inputs[${inputIndex}]`),
  )
  const inputCommands =
    value.inputCommands === undefined
      ? []
      : requireStringArray(value.inputCommands, `entries[${index}].inputCommands`)
  const outputs = requireStringArray(value.outputs, `entries[${index}].outputs`).map(
    (output, outputIndex) =>
      normalizeRelativePath(output, `entries[${index}].outputs[${outputIndex}]`),
  )
  assertUnique(inputs, `entries[${index}].inputs`)
  assertUnique(outputs, `entries[${index}].outputs`)

  return { id, cwd, command, inputs, inputCommands, outputs }
}

export function parseWorkdirCacheConfig(raw: string): WorkdirCacheConfig {
  const value = JSON.parse(raw) as unknown
  if (!isRecord(value)) throw new Error('workdir-cache config must be an object')
  if (value.version !== 1) throw new Error('workdir-cache version must be 1')
  if (!Array.isArray(value.entries)) throw new Error('workdir-cache entries must be an array')

  const entries = value.entries.map(parseEntry)
  const ids = entries.map((entry) => entry.id)
  assertUnique(ids, 'entries.id')
  return { version: 1, entries }
}

export function loadWorkdirCacheConfig(sourcePath: string): WorkdirCacheConfig | null {
  const configPath = join(sourcePath, WORKDIR_CACHE_CONFIG_PATH)
  if (!existsSync(configPath)) return null
  return parseWorkdirCacheConfig(readFileSync(configPath, 'utf8'))
}

export function loadWorkdirCacheConfigFromSource(
  sourcePath: string,
  rawConfig: string | null | undefined,
): WorkdirCacheConfig | null {
  if (rawConfig !== null && rawConfig !== undefined) {
    return parseWorkdirCacheConfig(rawConfig)
  }
  return loadWorkdirCacheConfig(sourcePath)
}

export function resolveEntryPath(
  sourcePath: string,
  entry: WorkdirCacheEntry,
  path: string,
): string {
  const resolved = normalize(join(sourcePath, entry.cwd, path))
  const cwdPath = normalize(join(sourcePath, entry.cwd))
  const rel = relative(cwdPath, resolved)
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`workdir-cache path escapes entry cwd: ${path}`)
  }
  return resolved
}
