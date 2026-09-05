import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { assertEnvironmentManifest } from './manifest.mjs'
import { canonicalPlatform, isCanonicalPlatform } from './platform.mjs'

function nonempty(value) {
  return typeof value === 'string' && value.length > 0
}

function isSha256(value) {
  return typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
}

function assertFormalManifest(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Formal target manifest must be an object')
  }
  if (value.schemaVersion !== 1 || value.manifestType !== 'formal-target') {
    throw new Error('Unsupported formal target manifest')
  }
  if (Object.hasOwn(value, 'humanToken')) {
    throw new Error('Formal target manifest must not contain a Human Session token')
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
  if (!isCanonicalPlatform(value.platform)) {
    throw new Error('Formal target platform must be linux, macos, or windows')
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
    !isSha256(artifact.serverSha256) ||
    !isSha256(artifact.daemonSha256) ||
    !isSha256(artifact.verifierSha256)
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

function sha256(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

export async function generateFormalTargetManifest({
  distRoot,
  targetId,
  serverUrl,
  reportRoot,
  fixtureRepoRoot,
  computerId,
  platform,
  architecture,
  read = readFile,
} = {}) {
  if (!isAbsolute(reportRoot)) throw new Error('reportRoot must be an absolute controller path')
  if (!nonempty(fixtureRepoRoot)) throw new Error('fixtureRepoRoot is required')
  const root = resolve(distRoot)
  const [buildInfo, verifierAudit, daemonManifest, daemonAudit, serverArchive] = await Promise.all([
    read(join(root, 'build-info.json'), 'utf8').then(JSON.parse),
    read(join(root, 'acceptance', 'beecodeai-runtime-test.audit.json'), 'utf8').then(JSON.parse),
    read(join(root, 'daemon', 'manifest.json'), 'utf8').then(JSON.parse),
    read(join(root, 'daemon', 'audit.json'), 'utf8').then(JSON.parse),
    read(join(root, 'server.docker'), null),
  ])
  const buildId = buildInfo?.buildId
  const gitSha = verifierAudit?.gitSha
  if (
    !buildId ||
    !gitSha ||
    verifierAudit?.buildId !== buildId ||
    daemonManifest?.buildId !== buildId ||
    daemonManifest?.gitSha !== gitSha
  )
    throw new Error('Dist artifacts do not share buildId and gitSha')
  const target = daemonManifest.targets?.find(
    (item) => item.platform === platform && item.architecture === architecture,
  )
  const auditTarget = target
    ? daemonAudit.targets?.find((item) => item.target === target.target)
    : undefined
  if (!target || !auditTarget) throw new Error('Daemon target platform/architecture not found')
  if (
    canonicalPlatform(auditTarget.platform) !== platform ||
    auditTarget.architecture !== architecture
  ) {
    throw new Error('Daemon target audit platform/architecture does not match manifest')
  }
  const daemonSha256 = target.bundle?.sha256 ?? target.binary?.sha256
  if (!daemonSha256) throw new Error('Daemon target has no packaged SHA-256')
  const manifest = {
    schemaVersion: 1,
    manifestType: 'formal-target',
    targetId,
    serverUrl,
    reportRoot,
    fixtureRepoRoot,
    computerId,
    platform,
    architecture,
    artifact: {
      buildId,
      gitSha,
      serverSha256: sha256(serverArchive),
      daemonSha256,
      verifierSha256: verifierAudit.sha256,
    },
  }
  return assertFormalManifest(manifest)
}
