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
  platform: string
  binary: FileRecord
  bundle?: FileRecord
  desktop?: FileRecord
  setup?: FileRecord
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

function fileRecord(path: string): Omit<FileRecord, 'file'> {
  const stats = statSync(path)
  if (!stats.isFile()) throw new Error(`Not a regular file: ${path}`)
  return { sha256: sha256(path), size: stats.size }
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
  installedDesktopExecutable,
  expectedRuntimeManifest,
  verifyMacOSCodeSignature = (path: string) => {
    execFileSync('codesign', ['--verify', '--verbose=2', path], { stdio: 'inherit' })
  },
}: {
  manifestPath: string
  target: string
  installedExecutable?: string
  installedDesktopExecutable?: string
  expectedRuntimeManifest?: unknown
  verifyMacOSCodeSignature?: (path: string) => void
}) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ReleaseManifest
  if (manifest.schemaVersion !== 2 || !/^\d{14}-[0-9a-f]{12}$/.test(manifest.buildId)) {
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
  const windows = target.startsWith('windows-')
  if (windows) {
    if (!record.setup || !record.desktop || record.bundle) {
      throw new Error('Windows release must expose desktop and Setup records without an archive')
    }
    assertFile(join(dirname(manifestPath), record.setup.file), record.setup, 'Windows Setup')
    if (installedDesktopExecutable)
      assertFile(installedDesktopExecutable, record.desktop, 'Installed Windows Desktop')
  } else {
    if (!record.bundle) throw new Error('Non-Windows release must expose a bundle')
    const bundlePath = join(dirname(manifestPath), record.bundle.file)
    assertFile(bundlePath, record.bundle, 'Bundle')
    const expectedEntries = ['beecodeai', 'install.sh']
    const entries = archiveEntries(bundlePath)
    if (JSON.stringify(entries) !== JSON.stringify(expectedEntries)) {
      throw new Error(`Bundle must contain exactly: ${expectedEntries.join(', ')}`)
    }
  }
  if (!installedExecutable) {
    if (windows) {
      return {
        ok: true,
        buildId: manifest.buildId,
        target,
        bundle: record.bundle,
        binary: record.binary,
        installedBinary: undefined,
        installedExecutable: undefined,
      }
    }
    throw new Error('Installed executable is required for non-Windows release acceptance')
  }
  const installedBinary = fileRecord(installedExecutable)
  if (record.platform === 'macos') {
    verifyMacOSCodeSignature(installedExecutable)
  } else if (
    installedBinary.size !== record.binary.size ||
    installedBinary.sha256 !== record.binary.sha256
  ) {
    throw new Error('Installed executable does not match release manifest')
  }
  const version = execFileSync(installedExecutable, ['--version'], { encoding: 'utf8' }).trim()
  if (version !== manifest.buildId) throw new Error('Installed executable Build ID mismatch')
  try {
    const verificationHelp = execFileSync(
      installedExecutable,
      ['daemon', 'verify-runtime', '--help'],
      { encoding: 'utf8' },
    )
    if (!verificationHelp.includes('verify-runtime')) throw new Error('missing command help')
  } catch {
    throw new Error('Runtime verification CLI is unavailable in the installed executable')
  }
  return {
    ok: true,
    buildId: manifest.buildId,
    target,
    bundle: record.bundle,
    binary: record.binary,
    installedBinary,
    installedExecutable,
  }
}
