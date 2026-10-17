import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { type HostPaths, healUserConfig, readHostStatus, runHostOnce } from '../../src/cli/host'
import {
  createHostUpgrader,
  daemonBinaryBackupPath,
  extractDaemonBinary,
  type HostHealthSnapshot,
  type HostUpgradeDependencies,
  mergeInstallTimeOverrides,
} from '../../src/cli/host-upgrade'
import { generateLaunchDaemonPlist } from '../../src/cli/launch-daemon'

const TARGET = '20260101000000-aaaaaaaaaaaa'
const OLD = '20250101000000-bbbbbbbbbbbb'
const TOKEN = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'

const temporaryDirectories: string[] = []
afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

interface Harness {
  dataRoot: string
  binaryPath: string
  backupPath: string
  servicePath: string
  events: string[]
  deps: HostUpgradeDependencies
  versionMode: number | null
  setDownload(sha256: string, content?: string): void
  setVersion(value: string): void
  setInspection(value: unknown): void
  setHealth(value: HostHealthSnapshot): void
  clock: { now(): number; sleep(ms: number): Promise<void> }
}

function unitContent(
  options: { port?: number; cpuQuota?: string; ioWeight?: string } = {},
): string {
  const portLine = options.port === undefined ? '' : `Environment=BEECODEAI_PORT=${options.port}\n`
  return [
    '[Unit]',
    'Description=BeeCodeAI Daemon',
    '',
    '[Service]',
    'Environment=BEECODEAI_ENV=v6',
    portLine.trimEnd(),
    `CPUQuota=${options.cpuQuota ?? '400%'}`,
    'MemoryHigh=70%',
    'MemoryMax=80%',
    `IOWeight=${options.ioWeight ?? '80'}`,
    'ExecStart="/x/bin/beecodeai" "daemon" "run"',
    '',
  ]
    .filter((line) => line !== '')
    .join('\n')
    .concat('\n')
}

function createHarness(): Harness {
  const base = mkdtempSync(join(tmpdir(), 'beecodeai-host-upgrade-'))
  temporaryDirectories.push(base)
  const dataRoot = join(base, '.beecodeai-v6-upgrade-test')
  mkdirSync(join(dataRoot, 'bin'), { recursive: true })
  const binaryPath = join(dataRoot, 'bin', 'beecodeai')
  const backupPath = daemonBinaryBackupPath(binaryPath)
  const servicePath = join(base, 'beecodeai-daemon-v6.service')
  writeFileSync(binaryPath, 'old-binary', { mode: 0o755 })

  const events: string[] = []
  let sha = TARGET.repeat(0) // placeholder
  let archiveContent = 'archive'
  const binaryContent = 'new-binary'
  let versionValue = TARGET
  let versionMode: number | null = null
  let inspection: unknown = {
    buildId: TARGET,
    service: {
      kind: 'systemd',
      name: 'beecodeai-daemon-v6',
      path: servicePath,
      content: unitContent(),
    },
  }
  let health: HostHealthSnapshot = { healthy: true, buildId: TARGET, reason: 'healthy' }
  let current = 0
  const clock = {
    now: () => current,
    sleep: async (ms: number) => {
      current += ms
    },
  }

  const deps: HostUpgradeDependencies = {
    download: async (_url, destination) => {
      writeFileSync(destination, archiveContent)
      return sha
    },
    extractBinary: async (_archivePath, destinationDir) => {
      mkdirSync(destinationDir, { recursive: true })
      const binary = join(destinationDir, 'beecodeai')
      writeFileSync(binary, binaryContent, { mode: 0o644 })
      return binary
    },
    runVersion: async (executable) => {
      versionMode = statSync(executable).mode & 0o777
      events.push('runVersion')
      return versionValue
    },
    prepareCandidate: async () => {
      events.push('prepareCandidate')
    },
    runInspect: async () => inspection,
    reloadService: async () => {
      events.push('reload')
    },
    restartService: async () => {
      events.push('restart')
    },
    probeHealth: async () => health,
    serviceDefinitionPath: () => servicePath,
    now: clock.now,
    sleep: clock.sleep,
    log: (line) => events.push(`log:${line}`),
  }

  return {
    dataRoot,
    binaryPath,
    backupPath,
    servicePath,
    events,
    deps,
    clock,
    get versionMode() {
      return versionMode
    },
    setDownload(nextSha, content = 'archive') {
      sha = nextSha
      archiveContent = content
    },
    setVersion(value) {
      versionValue = value
    },
    setInspection(value) {
      inspection = value
    },
    setHealth(value) {
      health = value
    },
  }
}

function createUpgrader(harness: Harness) {
  return createHostUpgrader({
    dataRoot: harness.dataRoot,
    binaryPath: harness.binaryPath,
    account: {
      user: 'tester',
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      home: harness.dataRoot,
    },
    dependencies: harness.deps,
  })
}

function plan() {
  return {
    buildId: TARGET,
    path: `/dl/${TARGET}/beecodeai-linux-x64.tar.gz`,
    url: 'http://server.test/dl/pkg.tar.gz',
    sha256: 'a'.repeat(64),
  }
}

describe('mergeInstallTimeOverrides', () => {
  it('preserves an explicit BEECODEAI_PORT the generator no longer emits', () => {
    const existing = unitContent({ port: 9701 })
    const generated = unitContent()
    const merged = mergeInstallTimeOverrides(existing, generated)
    expect(merged).toContain('Environment=BEECODEAI_PORT=9701')
    expect(merged.indexOf('Environment=BEECODEAI_PORT=9701')).toBeGreaterThan(
      merged.indexOf('Environment=BEECODEAI_ENV=v6'),
    )
    expect(merged.indexOf('Environment=BEECODEAI_PORT=9701')).toBeLessThan(
      merged.indexOf('ExecStart='),
    )
  })

  it('does not write a random port when the existing unit has none', () => {
    const merged = mergeInstallTimeOverrides(unitContent(), unitContent())
    expect(merged).not.toContain('BEECODEAI_PORT')
  })

  it('does not pin old env-derived resource values (candidate defaults apply)', () => {
    const existing = unitContent({ cpuQuota: '200%', ioWeight: '50' })
    const generated = unitContent({ cpuQuota: '400%', ioWeight: '80' })
    const merged = mergeInstallTimeOverrides(existing, generated)
    expect(merged).toContain('CPUQuota=400%')
    expect(merged).toContain('IOWeight=80')
  })

  it('returns the generated content when there is no existing definition', () => {
    expect(mergeInstallTimeOverrides(null, 'generated')).toBe('generated')
  })
})

describe('mergeInstallTimeOverrides (launchd plist)', () => {
  const plist = (options: { port?: number; dir?: string } = {}) =>
    generateLaunchDaemonPlist({
      label: 'com.beecodeai.daemon.v6',
      cwd: '/Users/alice',
      home: '/Users/alice',
      executablePath: '/Users/alice/.beecodeai-v6/bin/beecodeai',
      user: 'alice',
      group: 'staff',
      stdoutPath: '/Users/alice/.beecodeai-v6/logs/out.log',
      stderrPath: '/Users/alice/.beecodeai-v6/logs/err.log',
      environment: {
        BEECODEAI_ENV: 'v6',
        ...(options.port === undefined ? {} : { BEECODEAI_PORT: String(options.port) }),
        ...(options.dir === undefined ? {} : { BEECODEAI_DIR: options.dir }),
      },
    })

  it('preserves the explicit BEECODEAI_PORT byte-for-byte when the candidate plist omits it', () => {
    const existing = plist({ port: 9701 })
    const merged = mergeInstallTimeOverrides(existing, plist())
    // 端口是唯一安装期 override ⇒ 合并结果与已装定义完全相同，不触发定义重写/reload。
    expect(merged).toBe(existing)
  })

  it('does not write a fixed port when the installed plist has none', () => {
    const merged = mergeInstallTimeOverrides(plist(), plist())
    expect(merged).not.toContain('BEECODEAI_PORT')
  })

  it('does not pin env-derived BEECODEAI_DIR across upgrade (C2)', () => {
    const existing = plist({ dir: '/Users/alice/.beecodeai-v6-managed' })
    const merged = mergeInstallTimeOverrides(existing, plist())
    expect(merged).not.toContain('BEECODEAI_DIR')
  })
})

describe('HostUpgrader.apply', () => {
  it('replaces the binary atomically, rewrites the definition and commits on healthy gate', async () => {
    const harness = createHarness()
    harness.setDownload(plan().sha256)
    // installed unit had an explicit port; candidate definition has none and changes a line.
    writeFileSync(harness.servicePath, unitContent({ port: 9701 }), { mode: 0o644 })
    harness.setInspection({
      buildId: TARGET,
      service: {
        kind: 'systemd',
        name: 'beecodeai-daemon-v6',
        path: harness.servicePath,
        content: unitContent().replace(
          'Description=BeeCodeAI Daemon',
          'Description=BeeCodeAI Daemon v6',
        ),
      },
    })
    const upgrader = createUpgrader(harness)

    const result = await upgrader.apply(plan())

    expect(result).toMatchObject({ ok: true, buildId: TARGET })
    expect((harness.versionMode ?? 0) & 0o111).not.toBe(0)
    expect(readFileSync(harness.binaryPath, 'utf8')).toBe('new-binary')
    expect(existsSync(harness.backupPath)).toBe(false)
    const definition = readFileSync(harness.servicePath, 'utf8')
    expect(definition).toContain('Environment=BEECODEAI_PORT=9701')
    expect(definition).toContain('Description=BeeCodeAI Daemon v6')
    expect(harness.events).toContain('reload')
    expect(harness.events).toContain('restart')
    expect(existsSync(join(harness.dataRoot, 'bin', '.beecodeai-upgrade-x.tmp'))).toBe(false)
  })

  it('skips the definition rewrite and reload when only the generated content matches after port merge', async () => {
    const harness = createHarness()
    harness.setDownload(plan().sha256)
    writeFileSync(harness.servicePath, unitContent({ port: 9701 }), { mode: 0o644 })
    const upgrader = createUpgrader(harness)

    const result = await upgrader.apply(plan())

    expect(result).toMatchObject({ ok: true })
    expect(harness.events).not.toContain('reload')
    expect(readFileSync(harness.servicePath, 'utf8')).toBe(unitContent({ port: 9701 }))
    expect(harness.events).toContain('restart')
  })

  it('rejects a checksum mismatch without touching the current install', async () => {
    const harness = createHarness()
    harness.setDownload('b'.repeat(64))
    const upgrader = createUpgrader(harness)

    const result = await upgrader.apply(plan())

    expect(result).toMatchObject({ ok: false, code: 'ChecksumMismatch', rolledBack: false })
    expect(readFileSync(harness.binaryPath, 'utf8')).toBe('old-binary')
    expect(existsSync(harness.backupPath)).toBe(false)
    expect(harness.events).not.toContain('restart')
  })

  it('rejects a candidate whose --version is not the target', async () => {
    const harness = createHarness()
    harness.setDownload(plan().sha256)
    harness.setVersion(OLD)
    const upgrader = createUpgrader(harness)

    const result = await upgrader.apply(plan())

    expect(result).toMatchObject({ ok: false, code: 'VersionMismatch', rolledBack: false })
    expect(readFileSync(harness.binaryPath, 'utf8')).toBe('old-binary')
    expect(existsSync(harness.backupPath)).toBe(false)
  })

  it('rolls back to the previous binary and definition when the health gate fails', async () => {
    const harness = createHarness()
    harness.setDownload(plan().sha256)
    writeFileSync(harness.servicePath, unitContent({ port: 9701 }), { mode: 0o644 })
    harness.setHealth({ healthy: false, buildId: null, reason: 'status unreachable' })
    const upgrader = createUpgrader(harness)

    const result = await upgrader.apply(plan())

    expect(result).toMatchObject({ ok: false, code: 'HealthGateFailed', rolledBack: true })
    expect(readFileSync(harness.binaryPath, 'utf8')).toBe('old-binary')
    expect(readFileSync(harness.servicePath, 'utf8')).toBe(unitContent({ port: 9701 }))
    expect(existsSync(harness.backupPath)).toBe(false)
    expect(existsSync(`${harness.servicePath}.bak`)).toBe(false)
  })

  it('runs the platform candidate preparation before executing --version', async () => {
    const harness = createHarness()
    harness.setDownload(plan().sha256)

    const result = await createUpgrader(harness).apply(plan())

    expect(result).toMatchObject({ ok: true })
    expect(harness.events.indexOf('prepareCandidate')).toBeGreaterThanOrEqual(0)
    expect(harness.events.indexOf('prepareCandidate')).toBeLessThan(
      harness.events.indexOf('runVersion'),
    )
  })
})

describe('HostUpgrader.recover', () => {
  it('commits (removes .bak) when the replaced binary is already healthy', async () => {
    const harness = createHarness()
    writeFileSync(harness.backupPath, 'old-binary', { mode: 0o755 })
    harness.setHealth({ healthy: true, buildId: TARGET, reason: 'healthy' })
    const upgrader = createUpgrader(harness)

    const outcome = await upgrader.recover()

    expect(outcome).toMatchObject({ present: true, healthy: true, rolledBack: false })
    expect(existsSync(harness.backupPath)).toBe(false)
  })

  it('restores the previous binary when an uncommitted upgrade is unhealthy', async () => {
    const harness = createHarness()
    writeFileSync(harness.backupPath, 'old-binary', { mode: 0o755 })
    writeFileSync(harness.binaryPath, 'broken-new-binary', { mode: 0o755 })
    harness.setHealth({ healthy: false, buildId: null, reason: 'daemon status unreachable' })
    const upgrader = createUpgrader(harness)

    const outcome = await upgrader.recover()

    expect(outcome).toMatchObject({ present: true, healthy: false, rolledBack: true })
    expect(readFileSync(harness.binaryPath, 'utf8')).toBe('old-binary')
    expect(existsSync(harness.backupPath)).toBe(false)
    expect(harness.events).toContain('restart')
  })

  it('does nothing when there is no uncommitted .bak', async () => {
    const harness = createHarness()
    const upgrader = createUpgrader(harness)
    const outcome = await upgrader.recover()
    expect(outcome).toMatchObject({ present: false, rolledBack: false })
  })

  it('removes stale upgrade work files left by a killed run', async () => {
    const harness = createHarness()
    const binDir = dirname(harness.binaryPath)
    writeFileSync(join(binDir, '.beecodeai-upgrade-dead-beecodeai-linux-x64.tar.gz'), 'x')
    mkdirSync(join(binDir, '.beecodeai-upgrade-dead.d'), { recursive: true })
    writeFileSync(join(binDir, '.beecodeai-upgrade-dead.d', 'beecodeai'), 'y')

    await createUpgrader(harness).recover()

    expect(existsSync(join(binDir, '.beecodeai-upgrade-dead-beecodeai-linux-x64.tar.gz'))).toBe(
      false,
    )
    expect(existsSync(join(binDir, '.beecodeai-upgrade-dead.d'))).toBe(false)
  })
})

describe('healUserConfig', () => {
  function paths(dataRoot: string): HostPaths {
    return {
      dataRoot,
      deployment: 'v6',
      userConfigPath: join(dataRoot, 'daemon-config.json'),
      daemonBinaryPath: join(dataRoot, 'bin', 'beecodeai'),
    }
  }

  it('rewrites a missing user config from the root copy with install-user ownership', async () => {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-host-heal-'))
    temporaryDirectories.push(base)
    const dataRoot = join(base, '.beecodeai-v6-heal-test')
    mkdirSync(dataRoot)
    const account = {
      user: 'tester',
      uid: process.getuid?.() ?? 0,
      gid: process.getgid?.() ?? 0,
      home: base,
    }
    const connection = {
      computerId: 1,
      serverUrl: 'http://server.test',
      computerToken: TOKEN,
      deployment: 'v6',
      dataRoot,
      configPath: join(base, 'host.json'),
      source: 'root' as const,
    }

    const result = await healUserConfig(paths(dataRoot), connection, account)

    expect(result.healed).toBe(true)
    expect(JSON.parse(readFileSync(join(dataRoot, 'daemon-config.json'), 'utf8'))).toEqual({
      computerId: 1,
      serverUrl: 'http://server.test',
      computerToken: TOKEN,
    })
  })

  it('does not rewrite a valid user config', async () => {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-host-heal-'))
    temporaryDirectories.push(base)
    const dataRoot = join(base, '.beecodeai-v6-heal-test')
    mkdirSync(dataRoot)
    writeFileSync(
      join(dataRoot, 'daemon-config.json'),
      JSON.stringify({ computerId: 1, serverUrl: 'http://server.test', computerToken: TOKEN }),
    )
    const result = await healUserConfig(
      paths(dataRoot),
      {
        computerId: 1,
        serverUrl: 'http://server.test',
        computerToken: TOKEN,
        deployment: 'v6',
        dataRoot,
        configPath: join(base, 'host.json'),
        source: 'root',
      },
      { user: 'tester', uid: process.getuid?.() ?? 0, gid: process.getgid?.() ?? 0, home: base },
    )
    expect(result.healed).toBe(false)
  })
})

describe('readHostStatus', () => {
  it('reports host liveness, installed binary version, pending upgrade and last error', () => {
    const report = readHostStatus('v6', '/home/alice/.beecodeai-v6', {
      isSystemdUnitActive: (unit) => unit.endsWith('.timer'),
      readBuildId: () => TARGET,
      readLastError: () => 'hostSync failed: ECONNREFUSED',
      exists: () => true,
    })
    expect(report).toEqual({
      deployment: 'v6',
      unit: 'beecodeai-host-v6.service',
      timer: 'beecodeai-host-v6.timer',
      timerActive: true,
      serviceActive: false,
      installedBuildId: TARGET,
      binaryBuildId: TARGET,
      lastError: 'hostSync failed: ECONNREFUSED',
      upgradePending: true,
    })
  })

  it('reads the installed daemon build id and the libexec host build id separately', () => {
    const paths: string[] = []
    const report = readHostStatus('v6', '/home/alice/.beecodeai-v6', {
      isSystemdUnitActive: () => null,
      readBuildId: (executable) => {
        paths.push(executable)
        return null
      },
      readLastError: () => null,
      exists: () => false,
    })
    expect(paths).toEqual([
      '/home/alice/.beecodeai-v6/bin/beecodeai',
      '/usr/local/libexec/beecodeai-host-v6/beecodeai',
    ])
    expect(report.binaryBuildId).toBeNull()
  })

  it('degrades unknown values to null instead of guessing', () => {
    const report = readHostStatus('v6', '/home/alice/.beecodeai-v6', {
      isSystemdUnitActive: () => null,
      readBuildId: () => null,
      readLastError: () => null,
      exists: () => false,
    })
    expect(report).toMatchObject({
      timerActive: null,
      serviceActive: null,
      installedBuildId: null,
      binaryBuildId: null,
      lastError: null,
      upgradePending: false,
    })
  })
})

describe('runHostOnce upgrade reporting', () => {
  function recoveryDataRoot(): string {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-host-run-'))
    temporaryDirectories.push(base)
    const dataRoot = join(base, '.beecodeai-v6-run-test')
    mkdirSync(dataRoot)
    writeFileSync(
      join(dataRoot, 'daemon-config.json'),
      JSON.stringify({ computerId: 1, serverUrl: 'http://server.test', computerToken: TOKEN }),
    )
    return dataRoot
  }

  it('reports a failed sync when startup recovery rolled back an uncommitted upgrade', async () => {
    const dataRoot = recoveryDataRoot()
    const syncBodies: unknown[] = []
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      syncBodies.push(JSON.parse(String(init?.body)))
      return new Response(JSON.stringify({ action: 'none' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }) as typeof fetch

    const report = await runHostOnce(dataRoot, {
      platform: 'linux',
      rootTick: async () => undefined,
      fetchImpl,
      upgrade: {
        recover: async () => ({
          present: true,
          healthy: false,
          rolledBack: true,
          health: { healthy: false, buildId: null, reason: 'daemon status unreachable' },
          error: null,
          steps: [],
        }),
        apply: async () => ({ ok: true, buildId: TARGET, steps: [] }),
      },
    })

    expect(report.ok).toBe(false)
    expect(report.error?.code).toBe('StartupRecoveryRolledBack')
    expect(syncBodies).toEqual([
      { installedBuildId: null, status: 'failed', lastError: 'daemon status unreachable' },
    ])
  })

  it('reports a failed sync with lastError when the upgrade fails', async () => {
    const dataRoot = recoveryDataRoot()
    const syncBodies: unknown[] = []
    const fetchImpl = (async (_input: unknown, init?: RequestInit) => {
      syncBodies.push(JSON.parse(String(init?.body)))
      const first = syncBodies.length === 1
      return new Response(
        JSON.stringify(
          first
            ? {
                action: 'install',
                buildId: TARGET,
                path: `/dl/${TARGET}/beecodeai-linux-x64.tar.gz`,
                sha256: 'a'.repeat(64),
              }
            : { action: 'none' },
        ),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const report = await runHostOnce(dataRoot, {
      platform: 'linux',
      rootTick: async () => undefined,
      fetchImpl,
      upgrade: {
        recover: async () => ({
          present: false,
          healthy: false,
          rolledBack: false,
          health: null,
          error: null,
          steps: [],
        }),
        apply: async () => ({
          ok: false,
          code: 'HealthGateFailed',
          message: 'daemon did not become healthy',
          rolledBack: true,
          steps: [],
        }),
      },
    })

    expect(report.ok).toBe(false)
    expect(report.error?.code).toBe('HealthGateFailed')
    expect(syncBodies).toEqual([
      { installedBuildId: null, status: 'ok' },
      { installedBuildId: null, status: 'failed', lastError: 'daemon did not become healthy' },
    ])
  })
})

describe('extractDaemonBinary', () => {
  it('extracts beecodeai from a gzip package even when the temp file has no .tar.gz extension', () => {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-extract-'))
    temporaryDirectories.push(base)
    const sourceDir = join(base, 'src')
    mkdirSync(sourceDir)
    writeFileSync(join(sourceDir, 'beecodeai'), '#!/bin/sh\necho candidate\n', { mode: 0o755 })
    const archive = join(base, 'package.pkg')
    execFileSync('tar', ['-czf', archive, '-C', sourceDir, 'beecodeai'])

    const binary = extractDaemonBinary(archive, join(base, 'out'))

    expect(readFileSync(binary, 'utf8')).toContain('echo candidate')
  })

  it('falls back to copying a raw binary when the payload is not packed', () => {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-extract-'))
    temporaryDirectories.push(base)
    const archive = join(base, 'beecodeai')
    writeFileSync(archive, 'raw-binary-bytes', { mode: 0o755 })

    const binary = extractDaemonBinary(archive, join(base, 'out'))

    expect(readFileSync(binary, 'utf8')).toBe('raw-binary-bytes')
  })
})
