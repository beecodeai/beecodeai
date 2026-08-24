import { readFile } from 'node:fs/promises'
import { isAbsolute } from 'node:path'
import { assertEnvironmentManifest } from './manifest.mjs'

function nonempty(value) {
  return typeof value === 'string' && value.length > 0
}

function sha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

function assertFormalManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Formal target manifest must be an object')
  }
  if (value.schemaVersion !== 1 || value.manifestType !== 'formal-target') {
    throw new Error('Unsupported formal target manifest')
  }
  for (const field of [
    'targetId',
    'serverUrl',
    'reportRoot',
    'fixtureRepoRoot',
    'platform',
    'architecture',
  ]) {
    if (!nonempty(value[field])) throw new Error(`Formal target ${field} is required`)
  }
  const serverUrl = new URL(value.serverUrl)
  if (!['http:', 'https:'].includes(serverUrl.protocol)) {
    throw new Error('Formal target serverUrl must use HTTP or HTTPS')
  }
  if (!isAbsolute(value.reportRoot)) {
    throw new Error('Formal target reportRoot must be an absolute controller path')
  }
  if (!Number.isSafeInteger(value.computerId) || value.computerId <= 0) {
    throw new Error('Formal target computerId must be a positive integer')
  }
  const artifact = value.artifact
  if (
    !artifact ||
    !/^\d{14}-[0-9a-f]{12}$/u.test(artifact.buildId ?? '') ||
    !/^[0-9a-f]{40}$/u.test(artifact.gitSha ?? '') ||
    !sha256(artifact.serverSha256) ||
    !sha256(artifact.daemonSha256) ||
    !sha256(artifact.verifierSha256)
  ) {
    throw new Error('Formal target artifact identity is invalid')
  }
  return {
    ...value,
    target: {
      mode: 'formal-artifact',
      targetId: value.targetId,
      platform: value.platform,
      architecture: value.architecture,
      artifact,
    },
  }
}

export async function readVerificationManifest(path) {
  const value = JSON.parse(await readFile(path, 'utf8'))
  if (value?.manifestType === 'formal-target') return assertFormalManifest(value)
  const local = assertEnvironmentManifest(value)
  return {
    ...local,
    target: { mode: 'local-source', targetId: local.environmentId },
  }
}
