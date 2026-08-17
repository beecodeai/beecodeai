import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'

interface FileRecord {
  file: string
  sha256: string
  size: number
}
interface TargetRecord {
  target: string
  binary: FileRecord
  bundle: FileRecord
}
interface ReleaseManifest {
  schemaVersion: number
  buildId: string
  runtimeManifest: unknown
  targets: TargetRecord[]
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

function assertFile(path: string, expected: FileRecord, description: string): void {
  const stats = statSync(path)
  if (!stats.isFile() || stats.size !== expected.size || sha256(path) !== expected.sha256) {
    throw new Error(`${description} does not match release manifest`)
  }
}

function archiveEntries(path: string): string[] {
  let output: string
  if (path.endsWith('.tar.gz')) {
    output = execFileSync('tar', ['-tzf', path], { encoding: 'utf8' })
  } else if (process.platform === 'win32') {
    output = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '[IO.Compression.ZipFile]::OpenRead($args[0]).Entries | ForEach-Object FullName',
        path,
      ],
      { encoding: 'utf8' },
    )
  } else {
    output = execFileSync('unzip', ['-Z1', path], { encoding: 'utf8' })
  }
  return output.trim().split(/\r?\n/u).filter(Boolean).sort()
}

export function verifyReleaseArtifact({
  manifestPath,
  target,
  installedExecutable,
  expectedRuntimeManifest,
}: {
  manifestPath: string
  target: string
  installedExecutable: string
  expectedRuntimeManifest?: unknown
}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ReleaseManifest
  if (manifest.schemaVersion !== 1 || !/^\d{14}-[0-9a-f]{12}$/.test(manifest.buildId)) {
    throw new Error('Invalid release manifest')
  }
  if (
    expectedRuntimeManifest !== undefined &&
    JSON.stringify(manifest.runtimeManifest) !== JSON.stringify(expectedRuntimeManifest)
  ) {
    throw new Error('Runtime manifest does not match the installed Daemon contract')
  }
  const record = manifest.targets.find((item) => item.target === target)
  if (!record) throw new Error(`Target is not present in release manifest: ${target}`)
  const bundlePath = join(dirname(manifestPath), record.bundle.file)
  assertFile(bundlePath, record.bundle, 'Bundle')
  const windows = target.startsWith('windows-')
  const expectedEntries = windows ? ['beecodeai.exe', 'install.ps1'] : ['beecodeai', 'install.sh']
  const entries = archiveEntries(bundlePath)
  if (JSON.stringify(entries) !== JSON.stringify(expectedEntries.sort())) {
    throw new Error(`Bundle must contain exactly: ${expectedEntries.join(', ')}`)
  }
  assertFile(installedExecutable, record.binary, 'Installed executable')
  const version = execFileSync(installedExecutable, ['--version'], { encoding: 'utf8' }).trim()
  if (version !== manifest.buildId) throw new Error('Installed executable Build ID mismatch')
  return {
    ok: true,
    buildId: manifest.buildId,
    target,
    bundle: record.bundle,
    binary: record.binary,
    installedExecutable,
  }
}
