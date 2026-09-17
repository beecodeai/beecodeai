import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildServiceInspection,
  deploymentFromDataRoot,
  generateHostServiceFile,
  generateHostTimerFile,
  hostBinaryDir,
  hostBinaryPath,
  hostConfigFile,
  hostServiceFile,
  hostTimerFile,
  hostUnitBase,
  LinuxHostService,
  type LinuxHostServiceDependencies,
  parseHostConfig,
  readHostConfigAt,
  resolveHostPaths,
  resolveLinuxAccountByUid,
  serializeHostConfig,
} from '../../src/cli/host'

const SAMPLE_CONFIG = {
  computerId: 248727,
  serverUrl: 'https://server.example.test',
  computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
}

describe('deploymentFromDataRoot', () => {
  it('derives the deployment code from the .beecodeai- prefix', () => {
    expect(deploymentFromDataRoot('/home/alice/.beecodeai-v6')).toBe('v6')
    expect(deploymentFromDataRoot('/home/alice/.beecodeai-v6-test1')).toBe('v6-test1')
  })

  it('maps the legacy prod data root to prod', () => {
    expect(deploymentFromDataRoot('/home/alice/.beecodeai')).toBe('prod')
    expect(hostUnitBase('prod')).toBe('beecodeai-host')
  })

  it('rejects a data root without the deployment prefix', () => {
    expect(() => deploymentFromDataRoot('/home/alice/beecodeai-v6')).toThrow(
      /invalid daemon data root/,
    )
  })

  it('rejects a derived deployment code that fails the deployment pattern', () => {
    expect(() => deploymentFromDataRoot('/home/alice/.beecodeai-V6')).toThrow(
      /invalid deployment code/,
    )
  })
})

describe('resolveHostPaths', () => {
  it('derives config and binary paths from the data root', () => {
    expect(resolveHostPaths('/home/alice/.beecodeai-v6/')).toEqual({
      dataRoot: '/home/alice/.beecodeai-v6',
      deployment: 'v6',
      userConfigPath: '/home/alice/.beecodeai-v6/daemon-config.json',
      daemonBinaryPath: '/home/alice/.beecodeai-v6/bin/beecodeai',
    })
  })
})

describe('host artifact paths', () => {
  it('uses the beecodeai-host-<deployment> unit base', () => {
    expect(hostUnitBase('v6')).toBe('beecodeai-host-v6')
    expect(hostBinaryDir('v6')).toBe('/usr/local/libexec/beecodeai-host-v6')
    expect(hostBinaryPath('v6')).toBe('/usr/local/libexec/beecodeai-host-v6/beecodeai')
    expect(hostServiceFile('v6')).toBe('/etc/systemd/system/beecodeai-host-v6.service')
    expect(hostTimerFile('v6')).toBe('/etc/systemd/system/beecodeai-host-v6.timer')
    expect(hostConfigFile('v6')).toBe('/etc/beecodeai/beecodeai-host-v6.json')
  })
})

describe('generateHostServiceFile', () => {
  it('generates a oneshot root service that runs daemon host once', () => {
    const content = generateHostServiceFile({
      executablePath: '/usr/local/libexec/beecodeai-host-v6/beecodeai',
      dataRoot: '/home/alice/.beecodeai-v6',
    })
    expect(content).toMatch(/^Type=oneshot$/m)
    expect(content).toMatch(/^User=root$/m)
    expect(content).toMatch(/^TimeoutStartSec=0$/m)
    expect(content).toContain(
      'ExecStart="/usr/local/libexec/beecodeai-host-v6/beecodeai" "daemon" "host" "--data-root" "/home/alice/.beecodeai-v6"',
    )
  })

  it('quotes specifiers so systemd parses the unit', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-host-service-'))
    const serviceFile = join(tempDir, 'beecodeai-host-v6.service')
    writeFileSync(
      serviceFile,
      generateHostServiceFile({ executablePath: process.execPath, dataRoot: '/tmp/%root' }),
    )
    try {
      expect(() => execFileSync('systemd-analyze', ['verify', serviceFile])).not.toThrow()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('generateHostTimerFile', () => {
  it('fires 10s after boot and every 10s afterwards', () => {
    const content = generateHostTimerFile('v6')
    expect(content).toMatch(/^OnBootSec=10s$/m)
    expect(content).toMatch(/^OnUnitActiveSec=10s$/m)
    expect(content).toMatch(/^AccuracySec=1s$/m)
    expect(content).toMatch(/^Unit=beecodeai-host-v6.service$/m)
    expect(content).toMatch(/^WantedBy=timers.target$/m)
  })
})

describe('host connection config', () => {
  const config = { ...SAMPLE_CONFIG, deployment: 'v6', dataRoot: '/home/alice/.beecodeai-v6' }

  it('round-trips through serialize/parse', () => {
    expect(parseHostConfig(serializeHostConfig(config))).toEqual(config)
  })

  it('rejects a token that does not encode the computerId', () => {
    expect(() =>
      parseHostConfig(
        JSON.stringify({
          ...config,
          computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        }),
      ),
    ).toThrow()
  })

  it('rejects a relative dataRoot', () => {
    expect(() => parseHostConfig(JSON.stringify({ ...config, dataRoot: '.beecodeai-v6' }))).toThrow(
      /dataRoot must be an absolute path/,
    )
  })

  it('reads a config file and reports a missing one explicitly', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-host-config-'))
    const path = join(tempDir, 'host.json')
    try {
      expect(() => readHostConfigAt(path)).toThrow(/host connection config is missing/)
      writeFileSync(path, serializeHostConfig(config))
      expect(readHostConfigAt(path)).toEqual(config)
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('resolveLinuxAccountByUid', () => {
  it('resolves user, group and home from passwd/group', () => {
    expect(
      resolveLinuxAccountByUid(
        1001,
        () => 'alice:x:1001:1002::/home/alice:/bin/bash',
        () => 'developers:x:1002:',
      ),
    ).toEqual({ user: 'alice', group: 'developers', home: '/home/alice', shell: '/bin/bash' })
  })

  it('rejects a malformed passwd entry', () => {
    expect(() =>
      resolveLinuxAccountByUid(
        1001,
        () => 'alice:x',
        () => 'developers:x:1002:',
      ),
    ).toThrow(/invalid passwd entry/)
  })
})

describe('buildServiceInspection', () => {
  const account = { user: 'alice', group: 'developers', home: '/home/alice', shell: '/bin/bash' }

  it('builds the systemd daemon definition for a deployment', () => {
    const service = buildServiceInspection({
      platform: 'linux',
      deployment: 'v6-test1',
      dataRoot: '/home/alice/.beecodeai-v6-test1',
      account,
    })
    expect(service.kind).toBe('systemd')
    expect(service.name).toBe('beecodeai-daemon-v6-test1')
    expect(service.path).toBe('/etc/systemd/system/beecodeai-daemon-v6-test1.service')
    expect(service.content).toContain(
      'ExecStart="/home/alice/.beecodeai-v6-test1/bin/beecodeai" "daemon" "run"',
    )
    expect(service.content).toMatch(/^User=alice$/m)
    expect(service.content).toMatch(/^Environment=BEECODEAI_ENV=v6-test1$/m)
  })

  it('builds the launchd definition for macOS', () => {
    const service = buildServiceInspection({
      platform: 'darwin',
      deployment: 'v6',
      dataRoot: '/Users/alice/.beecodeai-v6',
      account: { user: 'alice', group: 'staff', home: '/Users/alice', shell: '/bin/zsh' },
    })
    expect(service.kind).toBe('launchd')
    expect(service.name).toBe('com.beecodeai.daemon.v6')
    expect(service.path).toBe('/Library/LaunchDaemons/com.beecodeai.daemon.v6.plist')
    expect(service.content).toContain('<string>/Users/alice/.beecodeai-v6/bin/beecodeai</string>')
  })

  it('builds the scheduled task definition for Windows', () => {
    const service = buildServiceInspection({
      platform: 'win32',
      deployment: 'v6',
      dataRoot: 'C:\\Users\\alice\\.beecodeai-v6',
    })
    expect(service.kind).toBe('windows')
    expect(service.name).toBe('BeeCodeAI Daemon v6')
    expect(service.path).toBe('BeeCodeAI Daemon v6')
    expect(service.content).toContain('--daemon-host')
  })

  it('requires an install account on Linux', () => {
    expect(() =>
      buildServiceInspection({ platform: 'linux', deployment: 'v6', dataRoot: '/x/.beecodeai-v6' }),
    ).toThrow(/requires the install account/)
  })
})

describe('LinuxHostService', () => {
  interface Operation {
    kind: string
    path?: string
    mode?: number
    args?: string[]
  }

  function createDependencies(options: { existing?: Set<string> } = {}) {
    const operations: Operation[] = []
    const existing = options.existing ?? new Set<string>()
    const dependencies: LinuxHostServiceDependencies = {
      copyExecutable: async (source, destination) => {
        existing.add(dirname(destination))
        operations.push({ kind: 'copy', path: `${source}->${destination}` })
      },
      writeRootFile: async (path, _content, mode) => {
        existing.add(path)
        operations.push({ kind: 'write', path, mode })
      },
      runSystemctl: async (args) => {
        operations.push({ kind: 'systemctl', args })
      },
      runSudo: async (args) => {
        operations.push({ kind: 'sudo', args })
      },
      removeFiles: async (paths) => {
        for (const path of paths) existing.delete(path)
        operations.push({ kind: 'removeFiles', args: paths })
      },
      removeDirectory: async (directory) => {
        existing.delete(directory)
        operations.push({ kind: 'removeDirectory', path: directory })
      },
      exists: async (path) => existing.has(path),
    }
    return { operations, dependencies, existing }
  }

  const input = {
    dataRoot: '/home/alice/.beecodeai-v6',
    sourceExecutable: '/home/alice/.beecodeai-v6/bin/beecodeai',
    config: { ...SAMPLE_CONFIG, deployment: 'v6', dataRoot: '/home/alice/.beecodeai-v6' },
  }

  it('installs the root-owned binary, unit/timer, connection copy and enables the timer', async () => {
    const { operations, dependencies } = createDependencies()
    const result = await new LinuxHostService('v6', dependencies).install(input)

    expect(result).toEqual({
      binary: '/usr/local/libexec/beecodeai-host-v6/beecodeai',
      service: '/etc/systemd/system/beecodeai-host-v6.service',
      timer: '/etc/systemd/system/beecodeai-host-v6.timer',
      config: '/etc/beecodeai/beecodeai-host-v6.json',
    })
    expect(operations).toEqual([
      {
        kind: 'copy',
        path: `${input.sourceExecutable}->/usr/local/libexec/beecodeai-host-v6/beecodeai`,
      },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-host-v6.service', mode: 0o644 },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-host-v6.timer', mode: 0o644 },
      { kind: 'write', path: '/etc/beecodeai/beecodeai-host-v6.json', mode: 0o600 },
      { kind: 'systemctl', args: ['daemon-reload'] },
      { kind: 'systemctl', args: ['enable', '--now', 'beecodeai-host-v6.timer'] },
    ])
  })

  it('is idempotent when install runs twice', async () => {
    const { dependencies } = createDependencies()
    const service = new LinuxHostService('v6', dependencies)
    await service.install(input)
    await expect(service.install(input)).resolves.toMatchObject({
      timer: '/etc/systemd/system/beecodeai-host-v6.timer',
    })
  })

  it('uninstalls timer, unit, connection copy and binary copy', async () => {
    const { operations, dependencies, existing } = createDependencies()
    await new LinuxHostService('v6', dependencies).install(input)
    operations.length = 0

    await new LinuxHostService('v6', dependencies).uninstall()
    expect(existing.has(hostTimerFile('v6'))).toBe(false)
    expect(existing.has(hostServiceFile('v6'))).toBe(false)
    expect(existing.has(hostConfigFile('v6'))).toBe(false)
    expect(operations).toEqual([
      { kind: 'sudo', args: ['systemctl', 'disable', '--now', 'beecodeai-host-v6.timer'] },
      {
        kind: 'removeFiles',
        args: [
          '/etc/systemd/system/beecodeai-host-v6.timer',
          '/etc/systemd/system/beecodeai-host-v6.service',
          '/etc/beecodeai/beecodeai-host-v6.json',
        ],
      },
      { kind: 'removeDirectory', path: '/usr/local/libexec/beecodeai-host-v6' },
      { kind: 'sudo', args: ['systemctl', 'daemon-reload'] },
    ])
  })

  it('is idempotent when uninstall runs on a clean host', async () => {
    const { operations, dependencies } = createDependencies()
    await new LinuxHostService('v6', dependencies).uninstall()
    expect(operations).toEqual([
      {
        kind: 'removeFiles',
        args: [
          '/etc/systemd/system/beecodeai-host-v6.timer',
          '/etc/systemd/system/beecodeai-host-v6.service',
          '/etc/beecodeai/beecodeai-host-v6.json',
        ],
      },
      { kind: 'sudo', args: ['systemctl', 'daemon-reload'] },
    ])
  })
})
