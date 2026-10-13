import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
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
    expect(script).toContain('tar -xzf "$TMP/pkg" -C "$TMP" beecodeai')
    expect(script).toContain('unzip -o -q "$TMP/pkg" beecodeai -d "$TMP"')
    expect(script).toContain('[ "$ACTUAL" = "$SHA" ]')
    expect(script).toContain('sha256 校验失败')
    expect(script).toContain('daemon install --deployment "$DEPLOYMENT" "$@"')
    // 脚本不解析 metadata、不下载 sha 文件
    expect(script).not.toContain('metadata.json')
    expect(script).not.toContain('sha256.json')
    expect(script).not.toContain('--server')
    expect(script).not.toContain('--build')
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
