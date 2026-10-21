import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { buildApp } from '../../src/app-builder.js'
import type { DaemonArtifactMetadata } from '../../src/daemon-artifacts.js'
import {
  buildPosixInstallBootstrap,
  buildWindowsInstallBootstrap,
  DEPLOYMENT_CODE_PATTERN,
  powershellQuote,
  shellQuote,
} from '../../src/daemon-install-bootstrap.js'
import type { ServerDependencies } from '../../src/dependencies.js'
import type { Router } from '../../src/router.js'

const buildId = '20260918000000-0123456789ab'
const serverUrl = 'http://server.tailnet.test:9630'

function metadata(overrides: Partial<DaemonArtifactMetadata> = {}): DaemonArtifactMetadata {
  return {
    schemaVersion: 1,
    buildId,
    gitSha: '0123456789abcdef0123456789abcdef01234567',
    createdAt: 1789000000000,
    targets: [
      {
        target: 'linux-x64',
        platform: 'linux',
        arch: 'x64',
        file: 'beecodeai-linux-x64.tar.gz',
        format: 'tar',
        sha256: 'a'.repeat(64),
        size: 100,
      },
      {
        target: 'macos-arm64',
        platform: 'macos',
        arch: 'arm64',
        file: 'beecodeai-macos-arm64.zip',
        format: 'zip',
        sha256: 'b'.repeat(64),
        size: 100,
      },
      {
        target: 'windows-x64-setup',
        platform: 'windows',
        arch: 'x64',
        file: 'beecodeai-windows-x64-setup.exe',
        displayName: `艺爪编程安装程序-${buildId}.exe`,
        format: 'exe',
        sha256: 'c'.repeat(64),
        size: 100,
        deployment: 'v7',
      },
    ],
    ...overrides,
  }
}

function writeArtifacts(root: string, data: DaemonArtifactMetadata): void {
  mkdirSync(join(root, data.buildId), { recursive: true })
  writeFileSync(join(root, data.buildId, 'metadata.json'), JSON.stringify(data))
}

const fakeDeps = { internalUrl: serverUrl } as unknown as ServerDependencies
const fakeRouter = {} as Router

const tempRoots: string[] = []
function tempArtifacts(): string {
  const root = mkdtempSync(join(tmpdir(), 'beecodeai-bootstrap-'))
  tempRoots.push(root)
  return root
}
afterEach(() => {
  while (tempRoots.length > 0) rmSync(tempRoots.pop() as string, { recursive: true, force: true })
})

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

describe('install bootstrap script generation', () => {
  it('quotes shell and powershell literals', () => {
    expect(shellQuote("a'b")).toBe("'a'\\''b'")
    expect(powershellQuote("a'b")).toBe("'a''b'")
  })

  it('burns targets, hashes and deployment into a minimal posix bootstrap', () => {
    const script = buildPosixInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata(),
    })
    expect(script).not.toBeNull()
    expect(script).toContain(`SERVER='${serverUrl}'`)
    expect(script).toContain(`BUILD='${buildId}'`)
    expect(script).toContain("DEPLOYMENT='v7'")
    expect(script).toContain("linux-x64) FILE='beecodeai-linux-x64.tar.gz'; SHA='aaaa")
    expect(script).toContain("macos-arm64) FILE='beecodeai-macos-arm64.zip'; SHA='bbbb")
    expect(script).toContain('tar -xzf "$TMP/pkg" -C "$TMP"')
    expect(script).toContain('unzip -o -q "$TMP/pkg" -d "$TMP"')
    // 整包解压：不再按成员过滤，Linux 包里的 beecodeai-desktop 也会一起落盘。
    expect(script).not.toContain('tar -xzf "$TMP/pkg" -C "$TMP" beecodeai')
    expect(script).not.toContain('unzip -o -q "$TMP/pkg" beecodeai -d "$TMP"')
    expect(script).toContain('[ "$ACTUAL" = "$SHA" ]')
    expect(script).toContain('sha256 校验失败')
    expect(script).toContain('[ -f "$TMP/beecodeai-desktop" ]')
    expect(script).toContain('daemon install --deployment "$DEPLOYMENT" "$@"')
    // 脚本不解析 metadata、不下载 sha 文件
    expect(script).not.toContain('metadata.json')
    expect(script).not.toContain('sha256.json')
    expect(script).not.toContain('--server')
    expect(script).not.toContain('--build')
  })

  it('extracts daemon and host from Linux/macOS archives and rejects a macOS archive without a host', () => {
    const root = tempArtifacts()
    const stage = join(root, 'stage')
    const stubBin = join(root, 'stub-bin')
    mkdirSync(stage, { recursive: true })
    mkdirSync(stubBin, { recursive: true })

    const fakeDaemon = [
      '#!/usr/bin/env bash',
      'ls -1 "$(dirname "$0")" > "$MARKER_DIR/files"',
      'echo "$*" > "$MARKER_DIR/args"',
      '',
    ].join('\n')
    writeFileSync(join(stage, 'beecodeai'), fakeDaemon, { mode: 0o755 })
    writeFileSync(join(stage, 'beecodeai-desktop'), 'host', { mode: 0o755 })

    writeFileSync(
      join(stubBin, 'curl'),
      [
        '#!/usr/bin/env bash',
        'out=""',
        'while [[ $# -gt 0 ]]; do',
        '  case "$1" in',
        '    -o) out="$2"; shift 2 ;;',
        '    *) shift ;;',
        '  esac',
        'done',
        'cp "$FAKE_PACKAGE" "$out"',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )
    writeFileSync(
      join(stubBin, 'uname'),
      [
        '#!/usr/bin/env bash',
        'case "$1" in',
        '  -s) echo "$FAKE_OS" ;;',
        '  -m) echo "$FAKE_ARCH" ;;',
        '  *) echo "$FAKE_OS" ;;',
        'esac',
        '',
      ].join('\n'),
      { mode: 0o755 },
    )

    const runScript = (
      script: string,
      pkg: string,
      fake: { os: string; arch: string },
      markerDir: string,
    ) => {
      const scriptPath = join(root, `install-${fake.os}-${fake.arch}.sh`)
      writeFileSync(scriptPath, script)
      mkdirSync(markerDir, { recursive: true })
      const result = spawnSync('bash', [scriptPath], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${stubBin}:${process.env.PATH ?? ''}`,
          FAKE_PACKAGE: pkg,
          FAKE_OS: fake.os,
          FAKE_ARCH: fake.arch,
          MARKER_DIR: markerDir,
        },
      })
      return { status: result.status, stderr: result.stderr }
    }

    const linuxPkg = join(root, 'beecodeai-linux-x64.tar.gz')
    execFileSync('tar', ['-czf', linuxPkg, '-C', stage, 'beecodeai', 'beecodeai-desktop'])
    const linuxScript = buildPosixInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata({
        targets: [
          {
            target: 'linux-x64',
            platform: 'linux',
            arch: 'x64',
            file: 'beecodeai-linux-x64.tar.gz',
            format: 'tar',
            sha256: sha256(linuxPkg),
            size: statSync(linuxPkg).size,
          },
        ],
      }),
    })
    expect(linuxScript).not.toBeNull()
    const linuxRun = runScript(
      linuxScript as string,
      linuxPkg,
      { os: 'Linux', arch: 'x86_64' },
      join(root, 'marker-linux'),
    )
    expect(linuxRun.status, linuxRun.stderr).toBe(0)
    const linuxFiles = readFileSync(join(root, 'marker-linux', 'files'), 'utf8')
    expect(linuxFiles).toContain('beecodeai')
    expect(linuxFiles).toContain('beecodeai-desktop')
    expect(readFileSync(join(root, 'marker-linux', 'args'), 'utf8')).toContain('daemon install')

    const macStage = join(root, 'mac-stage')
    mkdirSync(macStage, { recursive: true })
    writeFileSync(join(macStage, 'beecodeai'), fakeDaemon, { mode: 0o755 })
    writeFileSync(join(macStage, 'beecodeai-desktop'), 'host', { mode: 0o755 })
    const macPkg = join(root, 'beecodeai-macos-arm64.zip')
    execFileSync('zip', ['-q', '-X', macPkg, 'beecodeai', 'beecodeai-desktop'], { cwd: macStage })
    const macScript = buildPosixInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata({
        targets: [
          {
            target: 'macos-arm64',
            platform: 'macos',
            arch: 'arm64',
            file: 'beecodeai-macos-arm64.zip',
            format: 'zip',
            sha256: sha256(macPkg),
            size: statSync(macPkg).size,
          },
        ],
      }),
    })
    expect(macScript).not.toBeNull()
    const macRun = runScript(
      macScript as string,
      macPkg,
      { os: 'Darwin', arch: 'arm64' },
      join(root, 'marker-mac'),
    )
    expect(macRun.status, macRun.stderr).toBe(0)
    const macFiles = readFileSync(join(root, 'marker-mac', 'files'), 'utf8')
    expect(macFiles).toContain('beecodeai')
    expect(macFiles).toContain('beecodeai-desktop')
    expect(readFileSync(join(root, 'marker-mac', 'args'), 'utf8')).toContain('daemon install')

    // macOS 包缺 host：引导脚本在解压后明确失败，不交给 daemon install。
    const macNoHostStage = join(root, 'mac-no-host-stage')
    mkdirSync(macNoHostStage, { recursive: true })
    writeFileSync(join(macNoHostStage, 'beecodeai'), fakeDaemon, { mode: 0o755 })
    const macNoHostPkg = join(root, 'beecodeai-macos-arm64-no-host.zip')
    execFileSync('zip', ['-q', '-X', macNoHostPkg, 'beecodeai'], { cwd: macNoHostStage })
    const macNoHostScript = buildPosixInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata({
        targets: [
          {
            target: 'macos-arm64',
            platform: 'macos',
            arch: 'arm64',
            file: 'beecodeai-macos-arm64.zip',
            format: 'zip',
            sha256: sha256(macNoHostPkg),
            size: statSync(macNoHostPkg).size,
          },
        ],
      }),
    })
    const macNoHostRun = runScript(
      macNoHostScript as string,
      macNoHostPkg,
      { os: 'Darwin', arch: 'arm64' },
      join(root, 'marker-mac-no-host'),
    )
    expect(macNoHostRun.status).not.toBe(0)
    expect(macNoHostRun.stderr).toContain('包缺少 host')
  })
  it('returns null without any supported posix target', () => {
    const onlyWindows = metadata({
      targets: metadata().targets.filter((target) => target.target.startsWith('windows')),
    })
    expect(
      buildPosixInstallBootstrap({ serverUrl, buildId, deployment: 'v7', metadata: onlyWindows }),
    ).toBeNull()
  })

  it('burns the setup artifact into the windows bootstrap', () => {
    const script = buildWindowsInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata(),
    })
    expect(script).not.toBeNull()
    expect(script).toContain(`${serverUrl}/dl/${buildId}/beecodeai-windows-x64-setup.exe`)
    expect(script?.startsWith('\uFEFF')).toBe(true)
    expect(script).toContain(`'${'c'.repeat(64)}'`)
    expect(script).toContain('Invoke-WebRequest')
    expect(script).toContain('-UseBasicParsing')
    expect(script).toContain('param([string]$Config)')
    expect(script).toContain("$Deployment = 'v7'")
    expect(script).not.toContain('metadata.json')
    expect(script).toContain('try {')
    expect(script).toContain('} finally {')
    expect(script).toContain('Remove-Item -Path $setup -Force -ErrorAction SilentlyContinue')
    // Velopack Setup 用 --silent（不再有 /S --config），配置改由随后的 daemon install 完成。
    expect(script).toContain("ArgumentList @('--silent')")
    expect(script).not.toContain("'/S'")
    expect(script).toContain('daemon install --deployment $Deployment --no-start --config $Config')
    expect(script).toContain('--host-executable')
    const windowsText = script ?? ''
    const daemonInstallIndex = windowsText.indexOf(
      'daemon install --deployment $Deployment --no-start --config $Config',
    )
    const daemonStartIndex = windowsText.indexOf('& $daemon daemon start')
    expect(daemonInstallIndex).toBeGreaterThanOrEqual(0)
    expect(daemonStartIndex).toBeGreaterThan(daemonInstallIndex)
    expect(windowsText).toContain("Fail ('daemon start 退出码 ' + $LASTEXITCODE")
  })

  it('cleans the temporary setup in a finally block on every failure path', async () => {
    const script = buildWindowsInstallBootstrap({
      serverUrl,
      buildId,
      deployment: 'v7',
      metadata: metadata(),
    })
    const text = script ?? ''
    const tryIndex = text.indexOf('try {')
    const finallyIndex = text.indexOf('} finally {')
    const cleanupIndex = text.indexOf('Remove-Item -Path $setup')
    expect(tryIndex).toBeGreaterThanOrEqual(0)
    expect(finallyIndex).toBeGreaterThan(tryIndex)
    expect(cleanupIndex).toBeGreaterThan(finallyIndex)
    expect(text).toContain('exit 1')
    // 定义 $setup 之后的所有 Fail 都必须落在 try 内，才能被 finally 的清理覆盖。
    const setupIndex = text.indexOf('$setup =')
    expect(setupIndex).toBeLessThan(tryIndex)
    const guardedFailures = [...text.matchAll(/Fail /g)]
      .map((match) => match.index ?? -1)
      .filter((index) => index > setupIndex)
    expect(guardedFailures.length).toBeGreaterThanOrEqual(2)
    expect(guardedFailures.every((index) => index > tryIndex && index < finallyIndex)).toBe(true)

    const enterprise = await readFile(
      new URL('../../../deploy/enterprise/install.ps1', import.meta.url),
      'utf8',
    )
    const enterpriseFinallyIndex = enterprise.indexOf('} finally {')
    expect(enterprise.indexOf('Remove-Item -Path $setup')).toBeGreaterThan(enterpriseFinallyIndex)
    const enterpriseSetupIndex = enterprise.indexOf('$setup =')
    const enterpriseTryIndex = enterprise.lastIndexOf('try {', enterpriseFinallyIndex)
    expect(enterpriseSetupIndex).toBeLessThan(enterpriseTryIndex)
    const enterpriseFailures = [...enterprise.matchAll(/Fail /g)]
      .map((match) => match.index ?? -1)
      .filter((index) => index > enterpriseSetupIndex)
    expect(enterpriseFailures.length).toBeGreaterThanOrEqual(3)
    expect(
      enterpriseFailures.every(
        (index) => index > enterpriseTryIndex && index < enterpriseFinallyIndex,
      ),
    ).toBe(true)
  })

  it('returns null without the windows setup target', () => {
    const noSetup = metadata({
      targets: metadata().targets.filter((target) => target.target !== 'windows-x64-setup'),
    })
    expect(
      buildWindowsInstallBootstrap({ serverUrl, buildId, deployment: 'v7', metadata: noSetup }),
    ).toBeNull()
  })

  it('validates deployment codes', () => {
    expect(DEPLOYMENT_CODE_PATTERN.test('v7')).toBe(true)
    expect(DEPLOYMENT_CODE_PATTERN.test('v6-test1')).toBe(true)
    expect(DEPLOYMENT_CODE_PATTERN.test('v7; rm -rf /')).toBe(false)
    expect(DEPLOYMENT_CODE_PATTERN.test('V7')).toBe(false)
    expect(DEPLOYMENT_CODE_PATTERN.test('-v7')).toBe(false)
  })
})

describe('install bootstrap routes', () => {
  const appFor = (artifactsRoot: string | undefined, deployment: string | null) =>
    buildApp({
      deps: fakeDeps,
      router: fakeRouter,
      ...(artifactsRoot ? { artifactsRoot } : {}),
      deployment,
    })

  it('serves both bootstraps at the root with no-store', async () => {
    const root = tempArtifacts()
    writeArtifacts(root, metadata())
    const app = appFor(root, 'v7')

    const sh = await app.request('/install.sh')
    expect(sh.status).toBe(200)
    expect(sh.headers.get('content-type')).toContain('text/plain')
    expect(sh.headers.get('cache-control')).toBe('no-store')
    expect(await sh.text()).toContain('daemon install --deployment')

    const ps1 = await app.request('/install.ps1')
    expect(ps1.status).toBe(200)
    expect(await ps1.text()).toContain('beecodeai-windows-x64-setup.exe')
  })

  it('uses the request origin when the bridge provides it', async () => {
    const root = tempArtifacts()
    writeArtifacts(root, metadata())
    const app = appFor(root, 'v7')
    const origin = 'http://192.0.2.15:9630'
    const sh = await app.request('/install.sh', {
      headers: { 'x-beecodeai-request-origin': origin },
    })
    expect(await sh.text()).toContain(`SERVER='${origin}'`)
    const ps1 = await app.request('/install.ps1', {
      headers: { 'x-beecodeai-request-origin': origin },
    })
    expect(await ps1.text()).toContain(`${origin}/dl/${buildId}/`)
  })

  it('fails closed when there is no artifact', async () => {
    const root = tempArtifacts()
    const app = appFor(root, 'v7')
    const response = await app.request('/install.sh')
    expect(response.status).toBe(404)
    expect(await response.text()).toContain('no daemon artifact')
  })

  it('fails closed when the deployment is missing or invalid', async () => {
    const root = tempArtifacts()
    writeArtifacts(root, metadata())
    for (const deployment of [null, '', 'V7', 'v7; rm -rf /']) {
      const response = await appFor(root, deployment).request('/install.sh')
      expect(response.status, String(deployment)).toBe(503)
      expect(await response.text()).toContain('deployment is not configured')
    }
  })

  it('returns 404 when the metadata lacks the requested target', async () => {
    const root = tempArtifacts()
    const onlyLinux = metadata({
      targets: metadata().targets.filter((target) => target.target === 'linux-x64'),
    })
    writeArtifacts(root, onlyLinux)
    const app = appFor(root, 'v7')
    expect((await app.request('/install.sh')).status).toBe(200)
    expect((await app.request('/install.ps1')).status).toBe(404)
  })
})
