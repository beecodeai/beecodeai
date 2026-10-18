import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

const requiredStringFields = [
  'environmentId',
  'environmentRoot',
  'reportRoot',
  'fixtureRepoRoot',
  'serverUrl',
  'daemonUrl',
  'webappUrl',
  'databaseName',
]

function assertHttpUrl(value, field, { loopbackOnly = false } = {}) {
  const url = new URL(value)
  if (url.protocol !== 'http:' || (loopbackOnly && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname))) {
    throw new Error(`${field} must use an HTTP${loopbackOnly ? ' loopback' : ''} URL`)
  }
}

export function assertEnvironmentManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Environment manifest must be an object')
  }
  if (value.schemaVersion !== 1) throw new Error('Unsupported manifest schemaVersion')
  if (Object.hasOwn(value, 'humanToken')) {
    throw new Error('Environment manifest must not contain a Human Session token')
  }
  for (const field of requiredStringFields) {
    if (typeof value[field] !== 'string' || value[field].length === 0) {
      throw new Error(`Manifest ${field} must be a non-empty string`)
    }
  }
  assertHttpUrl(value.serverUrl, 'serverUrl')
  assertHttpUrl(value.webappUrl, 'webappUrl')
  assertHttpUrl(value.daemonUrl, 'daemonUrl', { loopbackOnly: true })
  if (!Number.isSafeInteger(value.computerId) || value.computerId <= 0) {
    throw new Error('Manifest computerId must be a positive integer')
  }
  const processNames = ['server', 'daemon', 'webapp']
  if (!value.processIds || typeof value.processIds !== 'object') {
    throw new Error('Manifest processIds must be an object')
  }
  for (const name of processNames) {
    if (!Number.isSafeInteger(value.processIds[name]) || value.processIds[name] <= 0) {
      throw new Error(`Manifest processIds.${name} must be a positive integer`)
    }
  }
  // 可选：本轮 environment start 进程 PID（精确 stop 用）。旧 manifest 不带该字段仍可读。
  if (
    Object.hasOwn(value, 'runnerPid') &&
    (!Number.isSafeInteger(value.runnerPid) || value.runnerPid <= 0)
  ) {
    throw new Error('Manifest runnerPid must be a positive integer')
  }
  return value
}

export async function readEnvironmentManifest(path) {
  const contents = await readFile(path, 'utf8')
  return assertEnvironmentManifest(JSON.parse(contents))
}

export async function writeEnvironmentManifest(path, manifest) {
  assertEnvironmentManifest(manifest)
  await mkdir(dirname(path), { recursive: true })
  const temporaryPath = `${path}.${process.pid}.${Date.now()}.tmp`
  try {
    await writeFile(temporaryPath, `${JSON.stringify(manifest, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    })
    await rename(temporaryPath, path)
  } finally {
    await rm(temporaryPath, { force: true })
  }
}
