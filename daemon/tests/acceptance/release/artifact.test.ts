import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { verifyReleaseArtifact } from '../../../src/acceptance/release/artifact'

const root = resolve('../tmp/release-artifact-test')
const buildId = '20260818000000-123456789abc'
const sha256 = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex')

afterAll(() => {
  rmSync(root, { recursive: true, force: true })
})

function fixture(extraEntry = false, platform = 'linux', runtimeVerificationCli = true) {
  rmSync(root, { recursive: true, force: true })
  const packageDir = `${root}/package`
  mkdirSync(packageDir, { recursive: true })
  const binary = `${packageDir}/beecodeai`
  writeFileSync(
    binary,
    `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${buildId}'; exit 0; fi\n${runtimeVerificationCli ? "echo 'Usage: beecodeai daemon verify-runtime'" : 'exit 64'}\n`,
  )
  chmodSync(binary, 0o755)
  writeFileSync(`${packageDir}/install.sh`, '#!/bin/sh\n')
  if (extraEntry) writeFileSync(`${packageDir}/README`, 'unexpected\n')
  const bundle = `${root}/linux-x64.tar.gz`
  execFileSync('tar', [
    '-czf',
    bundle,
    '-C',
    packageDir,
    ...Object.keys({
      beecodeai: true,
      'install.sh': true,
      ...(extraEntry ? { README: true } : {}),
    }),
  ])
  const manifest = `${root}/manifest.json`
  writeFileSync(
    manifest,
    `${JSON.stringify({
      schemaVersion: 2,
      buildId,
      runtimeManifest: { claude: { deliveryLevel: 'required' } },
      targets: [
        {
          target: platform === 'macos' ? 'macos-arm64' : 'linux-x64',
          platform,
          binary: { file: 'beecodeai', sha256: sha256(binary), size: statSync(binary).size },
          bundle: { file: 'linux-x64.tar.gz', sha256: sha256(bundle), size: statSync(bundle).size },
        },
      ],
    })}\n`,
  )
  return { manifest, bundle, binary }
}

describe('release artifact verification', () => {
  it('binds a Windows Setup and installed Desktop to one manifest', () => {
    rmSync(root, { recursive: true, force: true })
    mkdirSync(root, { recursive: true })
    const binary = `${root}/beecodeai.exe`
    const desktop = `${root}/installed-desktop.exe`
    const setup = `${root}/BeeCodeAI-Setup.exe`
    writeFileSync(
      binary,
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo '${buildId}'; else echo 'Usage: beecodeai daemon verify-runtime'; fi\n`,
    )
    writeFileSync(desktop, 'desktop\n')
    writeFileSync(setup, 'setup\n')
    chmodSync(binary, 0o755)
    const manifest = `${root}/manifest.json`
    writeFileSync(
      manifest,
      `${JSON.stringify({
        schemaVersion: 2,
        buildId,
        runtimeManifest: {},
        targets: [
          {
            target: 'windows-x64',
            platform: 'windows',
            binary: { file: 'beecodeai.exe', sha256: sha256(binary), size: statSync(binary).size },
            desktop: {
              file: 'beecodeai-desktop.exe',
              sha256: sha256(desktop),
              size: statSync(desktop).size,
            },
            setup: {
              file: 'BeeCodeAI-Setup.exe',
              sha256: sha256(setup),
              size: statSync(setup).size,
            },
          },
        ],
      })}\n`,
    )
    expect(
      verifyReleaseArtifact({
        manifestPath: manifest,
        target: 'windows-x64',
        installedExecutable: binary,
        installedDesktopExecutable: desktop,
      }),
    ).toMatchObject({ ok: true, buildId, target: 'windows-x64' })
  })

  it('binds the two-file bundle to the installed executable and build ID', () => {
    const paths = fixture()
    expect(
      verifyReleaseArtifact({
        manifestPath: paths.manifest,
        target: 'linux-x64',
        installedExecutable: paths.binary,
      }),
    ).toMatchObject({ ok: true, buildId, target: 'linux-x64' })
  })

  it('accepts a locally ad-hoc-signed macOS executable and reports its installed hash', () => {
    const paths = fixture(false, 'macos')
    const installed = `${root}/installed-beecodeai`
    writeFileSync(
      installed,
      `${readFileSync(paths.binary, 'utf8')}# local signature changes bytes\n`,
    )
    chmodSync(installed, 0o755)
    let verifiedPath = ''

    const result = verifyReleaseArtifact({
      manifestPath: paths.manifest,
      target: 'macos-arm64',
      installedExecutable: installed,
      verifyMacOSCodeSignature: (path) => {
        verifiedPath = path
      },
    })

    expect(verifiedPath).toBe(installed)
    expect(result.binary.sha256).not.toBe(sha256(installed))
    expect(result.installedBinary.sha256).toBe(sha256(installed))
  })

  it('rejects an archive with any third file', () => {
    const paths = fixture(true)
    expect(() =>
      verifyReleaseArtifact({
        manifestPath: paths.manifest,
        target: 'linux-x64',
        installedExecutable: paths.binary,
      }),
    ).toThrow('exactly: beecodeai, install.sh')
  })

  it('rejects an installed executable without the packaged Runtime verification CLI', () => {
    const paths = fixture(false, 'linux', false)

    expect(() =>
      verifyReleaseArtifact({
        manifestPath: paths.manifest,
        target: 'linux-x64',
        installedExecutable: paths.binary,
      }),
    ).toThrow('Runtime verification CLI is unavailable')
  })
})
