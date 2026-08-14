import { randomUUID } from 'node:crypto'
import { chown, chmod, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const FIELD_NAMES = new Set(['computerId', 'serverUrl'])

function fail(message) {
  throw new Error(message)
}

export function parseComputerConfig(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('config must be an object')
  }
  for (const key of Object.keys(value)) {
    if (!FIELD_NAMES.has(key)) fail(`unknown field: ${key}`)
  }
  if (Object.keys(value).length !== FIELD_NAMES.size) fail('config requires computerId and serverUrl')
  const computerId = value.computerId
  if (
    typeof computerId !== 'string' ||
    computerId.length < 1 ||
    computerId.length > 256 ||
    computerId.trim().length === 0
  ) {
    fail('computerId must be a non-blank string of at most 256 characters')
  }
  if (typeof value.serverUrl !== 'string') fail('serverUrl must be an HTTP(S) origin URL')
  let url
  try {
    url = new URL(value.serverUrl)
  } catch {
    fail('serverUrl must be an HTTP(S) origin URL')
  }
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/'
  ) {
    fail('serverUrl must be an HTTP(S) origin URL')
  }
  return { computerId, serverUrl: url.origin }
}

export function parseComputerConfigText(text) {
  let value
  try {
    value = JSON.parse(text)
  } catch (error) {
    fail(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return parseComputerConfig(value)
}

export async function assertInstallPreflight({ path, expected, uid, gid }) {
  const canonicalExpected = parseComputerConfig(expected)
  let metadata
  try {
    metadata = await stat(path)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return { existing: false, config: null }
    }
    throw error
  }
  if (!metadata.isFile()) fail('existing config is not a regular file')
  if ((metadata.mode & 0o777) !== 0o600) fail('existing config must have mode 0600')
  if (metadata.uid !== uid || metadata.gid !== gid) fail('existing config owner does not match target user')
  let config
  try {
    config = parseComputerConfigText(await readFile(path, 'utf8'))
  } catch (error) {
    fail(`invalid existing config: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (
    config.computerId !== canonicalExpected.computerId ||
    config.serverUrl !== canonicalExpected.serverUrl
  ) {
    fail('existing config identity conflict')
  }
  return { existing: true, config }
}

export async function writeComputerConfigAtomic(path, value, { uid, gid } = {}) {
  const config = parseComputerConfig(value)
  const directoryPath = dirname(path)
  await mkdir(directoryPath, { recursive: true })
  const tempPath = join(directoryPath, `.daemon-config.${randomUUID()}.tmp`)
  let file
  try {
    file = await open(tempPath, 'wx', 0o600)
    await file.writeFile(`${JSON.stringify(config)}\n`, 'utf8')
    await file.sync()
    await file.close()
    file = undefined
    if (uid !== undefined || gid !== undefined) {
      if (!Number.isInteger(uid) || !Number.isInteger(gid)) fail('uid and gid must be integers')
      await chown(tempPath, uid, gid)
    }
    await chmod(tempPath, 0o600)
    await rename(tempPath, path)
    const directory = await open(directoryPath, 'r')
    try {
      await directory.sync()
    } finally {
      await directory.close()
    }
  } catch (error) {
    await file?.close().catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
}
