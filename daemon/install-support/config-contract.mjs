import { randomUUID } from 'node:crypto'
import { chmod, chown, lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

const FINAL_FIELD_NAMES = new Set(['computerId', 'serverUrl', 'computerToken'])
const INSTALL_FIELD_NAMES = new Set(['computerId', 'serverUrl', 'enrollmentCode'])
export const DAEMON_INSTALL_CONFIG_PREFIX = 'beecodeai_'

function fail(message) {
  throw new Error(message)
}

function parseBaseConfig(value, fieldNames, credentialName, credentialLength) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail('config must be an object')
  }
  for (const key of Object.keys(value)) {
    if (!fieldNames.has(key)) fail(`unknown field: ${key}`)
  }
  if (Object.keys(value).length !== fieldNames.size)
    fail(`config requires computerId, serverUrl and ${credentialName}`)
  const computerId = value.computerId
  if (!Number.isSafeInteger(computerId) || computerId <= 0) {
    fail('computerId must be a positive safe integer')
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
  const credential = value[credentialName]
  const validCredential =
    typeof credential === 'string' &&
    (credentialName === 'computerToken'
      ? /^[1-9][0-9]*\.[A-Za-z0-9_-]{43}$/.test(credential)
      : new RegExp(`^[A-Za-z0-9_-]{${credentialLength}}$`).test(credential))
  if (!validCredential)
    fail(
      credentialName === 'computerToken'
        ? 'computerToken must be computerId followed by 43 Base64URL characters'
        : `${credentialName} must be exactly ${credentialLength} Base64URL characters`,
    )
  return { computerId, serverUrl: url.origin, [credentialName]: credential }
}

export function parseComputerConfig(value) {
  const parsed = parseBaseConfig(value, FINAL_FIELD_NAMES, 'computerToken', 43)
  const match = /^([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(value.computerToken)
  if (!match || Number(match[1]) !== parsed.computerId)
    fail('computerToken must encode the same computerId')
  return parsed
}

export function parseInstallConfig(value) {
  return parseBaseConfig(value, INSTALL_FIELD_NAMES, 'enrollmentCode', 12)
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

export function parseDaemonInstallConfig(text) {
  if (typeof text !== 'string' || !text.startsWith(DAEMON_INSTALL_CONFIG_PREFIX)) {
    fail(`install config must start with ${DAEMON_INSTALL_CONFIG_PREFIX}`)
  }
  const payload = text.slice(DAEMON_INSTALL_CONFIG_PREFIX.length)
  if (!payload || !/^[A-Za-z0-9_-]+$/u.test(payload)) {
    fail('install config payload must be unpadded Base64URL')
  }
  let bytes
  try {
    bytes = Buffer.from(payload, 'base64url')
  } catch {
    fail('install config payload must be unpadded Base64URL')
  }
  if (bytes.toString('base64url') !== payload) {
    fail('install config payload must be canonical unpadded Base64URL')
  }
  let json
  try {
    json = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    fail('install config payload must contain UTF-8 JSON')
  }
  let value
  try {
    value = JSON.parse(json)
  } catch (error) {
    fail(`invalid JSON: ${error instanceof Error ? error.message : String(error)}`)
  }
  return parseInstallConfig(value)
}

export async function assertInstallPreflight({ path, expected, uid, gid }) {
  const canonicalExpected = parseComputerConfig(expected)
  let metadata
  try {
    metadata = await lstat(path)
  } catch (error) {
    if (error && typeof error === 'object' && error.code === 'ENOENT') {
      return { existing: false, config: null }
    }
    throw error
  }
  if (metadata.isSymbolicLink()) fail('existing config must not be a symbolic link')
  if (!metadata.isFile()) fail('existing config is not a regular file')
  if ((metadata.mode & 0o777) !== 0o600) fail('existing config must have mode 0600')
  if (metadata.uid !== uid || metadata.gid !== gid)
    fail('existing config owner does not match target user')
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

async function ensureOwnedDataRoot(rootPath, uid, gid) {
  let metadata
  try {
    metadata = await lstat(rootPath)
  } catch (error) {
    if (!error || typeof error !== 'object' || error.code !== 'ENOENT') throw error
    await mkdir(rootPath, { recursive: true })
    metadata = await lstat(rootPath)
  }
  if (metadata.isSymbolicLink()) fail('data root must not be a symbolic link')
  if (!metadata.isDirectory()) fail('data root must be a directory')
  if (uid !== undefined || gid !== undefined) {
    if (!Number.isInteger(uid) || !Number.isInteger(gid)) fail('uid and gid must be integers')
    await chown(rootPath, uid, gid)
  }
}

async function assertExpectedSnapshot(path, expectedSnapshot, uid, gid) {
  if (!expectedSnapshot) return
  if (!expectedSnapshot.existing) {
    try {
      await lstat(path)
    } catch (error) {
      if (error && typeof error === 'object' && error.code === 'ENOENT') return
      throw error
    }
    fail('configuration changed during install')
  }
  if (!expectedSnapshot.config) fail('invalid expected config snapshot')
  try {
    await assertInstallPreflight({ path, expected: expectedSnapshot.config, uid, gid })
  } catch (error) {
    throw new Error(
      `configuration changed during install: ${error instanceof Error ? error.message : String(error)}`,
    )
  }
}

export function shouldSyncConfigDirectory(platform = process.platform) {
  return platform !== 'win32'
}

export async function prepareComputerConfigWrite(path, value, options = {}) {
  const { uid, gid, dataRoot, expectedSnapshot } = options
  const config = parseComputerConfig(value)
  const directoryPath = dirname(path)
  const rootPath = dataRoot ?? directoryPath
  if (rootPath !== directoryPath) fail('dataRoot must be the config parent directory')
  await ensureOwnedDataRoot(rootPath, uid, gid)
  const tempPath = join(directoryPath, `.daemon-config.${randomUUID()}.tmp`)
  let file
  try {
    file = await open(tempPath, 'wx', 0o600)
    await file.writeFile(`${JSON.stringify(config)}\n`, 'utf8')
    await file.sync()
    await file.close()
    file = undefined
    if (uid !== undefined || gid !== undefined) await chown(tempPath, uid, gid)
    await chmod(tempPath, 0o600)
  } catch (error) {
    await file?.close().catch(() => undefined)
    await unlink(tempPath).catch(() => undefined)
    throw error
  }
  let settled = false
  return {
    async commit() {
      if (settled) fail('prepared config write is already settled')
      settled = true
      try {
        await assertExpectedSnapshot(path, expectedSnapshot, uid, gid)
        await rename(tempPath, path)
        if (shouldSyncConfigDirectory()) {
          const directory = await open(directoryPath, 'r')
          try {
            await directory.sync()
          } finally {
            await directory.close()
          }
        }
      } catch (error) {
        await unlink(tempPath).catch(() => undefined)
        throw error
      }
    },
    async abort() {
      if (settled) return
      settled = true
      await unlink(tempPath).catch(() => undefined)
    },
  }
}

export async function writeComputerConfigAtomic(path, value, options = {}) {
  const prepared = await prepareComputerConfigWrite(path, value, options)
  await prepared.commit()
}
