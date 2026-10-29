import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'
import { assertEnvironmentManifest } from './manifest.mjs'
import { isCanonicalPlatform } from './platform.mjs'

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
  serverArtifactsDir,
  read = readFile,
} = {}) {
  if (!isAbsolute(reportRoot)) throw new Error('reportRoot must be an absolute controller path')
  if (!nonempty(fixtureRepoRoot)) throw new Error('fixtureRepoRoot is required')
  if (!nonempty(serverArtifactsDir)) throw new Error('serverArtifactsDir is required')
  const root = resolve(distRoot)
  const [buildInfo, verifierAudit, daemonMetadata] = await Promise.all([
    read(join(root, 'build-info.json'), 'utf8').then(JSON.parse),
    read(join(root, 'acceptance', 'beecodeai-runtime-test.audit.json'), 'utf8').then(JSON.parse),
    read(join(serverArtifactsDir, 'metadata.json'), 'utf8').then(JSON.parse),
  ])
  const buildId = buildInfo?.buildId
  const gitSha = verifierAudit?.gitSha
  if (
    !buildId ||
    !gitSha ||
    verifierAudit?.buildId !== buildId ||
    daemonMetadata?.buildId !== buildId ||
    daemonMetadata?.gitSha !== gitSha
  )
    throw new Error('Dist artifacts do not share buildId and gitSha')
  const target = daemonMetadata.files?.find(
    (item) =>
      item.kind === 'daemon' &&
      item.platform === platform &&
      item.arch === architecture,
  )
  if (!target) throw new Error('Daemon target not found')
  if (!isCanonicalPlatform(target.platform)) {
    throw new Error('Daemon target platform must be linux, macos, or windows')
  }
  const daemonSha256 = target.sha256
  if (!daemonSha256) throw new Error('Daemon target has no packaged SHA-256')
  const serverArch = architecture === 'x64' ? 'amd64' : architecture
  const serverArchive = await read(
    join(root, 'release', `beecodeai-${buildId}`, 'images', serverArch, 'beecodeai-server.docker'),
    null,
  )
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
