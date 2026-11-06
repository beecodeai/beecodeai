import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildServiceInspection,
  deploymentFromDataRoot,
  desktopBinaryDir,
  desktopBinaryPath,
  desktopConfigFile,
  desktopLaunchDaemonLabel,
  desktopLaunchDaemonPlistPath,
  desktopLogName,
  desktopServiceFile,
  desktopTimerFile,
  desktopUnitBase,
  generateDesktopLaunchDaemonPlist,
  generateDesktopServiceFile,
  generateDesktopTimerFile,
  LinuxDesktopService,
  type LinuxDesktopServiceDependencies,
  linuxDesktopLastError,
  MacOSDesktopService,
  type MacOSDesktopServiceDependencies,
  macosDesktopLastError,
  readMacOSDesktopStatus,
  resolveDesktopPaths,
  resolveLinuxAccountByUid,
} from '../../src/cli/desktop'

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

  it('rejects the legacy no-suffix data root', () => {
    expect(() => deploymentFromDataRoot('/home/alice/.beecodeai')).toThrow(
      /invalid daemon data root/,
    )
    // prod 现在是普通代号，不再有无后缀特例。
    expect(desktopUnitBase('prod')).toBe('beecodeai-desktop-prod')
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

describe('resolveDesktopPaths', () => {
  it('derives config and binary paths from the data root', () => {
    expect(resolveDesktopPaths('/home/alice/.beecodeai-v6/')).toEqual({
      dataRoot: '/home/alice/.beecodeai-v6',
      deployment: 'v6',
      userConfigPath: '/home/alice/.beecodeai-v6/daemon-config.json',
      daemonBinaryPath: '/home/alice/.beecodeai-v6/bin/beecodeai',
    })
  })
})

describe('host artifact paths', () => {
  it('uses the beecodeai-desktop-<deployment> unit base', () => {
    expect(desktopUnitBase('v6')).toBe('beecodeai-desktop-v6')
    expect(desktopBinaryDir('v6')).toBe('/usr/local/libexec/beecodeai-desktop-v6')
    expect(desktopBinaryPath('v6')).toBe(
      '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
    )
    expect(desktopServiceFile('v6')).toBe('/etc/systemd/system/beecodeai-desktop-v6.service')
    expect(desktopTimerFile('v6')).toBe('/etc/systemd/system/beecodeai-desktop-v6.timer')
    expect(desktopConfigFile('v6')).toBe('/etc/beecodeai/beecodeai-desktop-v6.json')
  })
})

describe('generateDesktopServiceFile', () => {
  it('generates a oneshot root service that runs the Rust host once', () => {
    const content = generateDesktopServiceFile({
      executablePath: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      dataRoot: '/home/alice/.beecodeai-v6',
      deployment: 'v6',
    })
    expect(content).toMatch(/^Description=BeeCodeAI Desktop \(v6\)$/m)
    expect(content).toMatch(/^Type=oneshot$/m)
    expect(content).toMatch(/^User=root$/m)
    expect(content).toMatch(/^WorkingDirectory=\/home\/alice\/\.beecodeai-v6$/m)
    expect(content).toMatch(/^TimeoutStartSec=0$/m)
    expect(content).toContain(
      'ExecStart="/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop" "tick" "--data-root" "/home/alice/.beecodeai-v6"',
    )
    expect(content).not.toContain('"daemon" "host"')
  })

  it('escapes % and backslashes in WorkingDirectory like the daemon unit', () => {
    const content = generateDesktopServiceFile({
      executablePath: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      dataRoot: '/home/alice/Bee Code%/v6',
      deployment: 'v6',
    })
    expect(content).toMatch(/^WorkingDirectory=\/home\/alice\/Bee Code%%\/v6$/m)
  })

  it('quotes specifiers so systemd parses the unit', () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'beecodeai-desktop-service-'))
    const serviceFile = join(tempDir, 'beecodeai-desktop-v6.service')
    writeFileSync(
      serviceFile,
      generateDesktopServiceFile({
        executablePath: process.execPath,
        dataRoot: '/tmp/%root',
        deployment: 'v6',
      }),
    )
    try {
      expect(() => execFileSync('systemd-analyze', ['verify', serviceFile])).not.toThrow()
    } finally {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })
})

describe('generateDesktopTimerFile', () => {
  it('fires 10s after boot and every 10s afterwards', () => {
    const content = generateDesktopTimerFile('v6')
    expect(content).toMatch(/^Description=BeeCodeAI Desktop Timer \(v6\)$/m)
    expect(content).toMatch(/^OnBootSec=10s$/m)
    expect(content).toMatch(/^OnUnitActiveSec=10s$/m)
    expect(content).toMatch(/^AccuracySec=1s$/m)
    expect(content).toMatch(/^Unit=beecodeai-desktop-v6.service$/m)
    expect(content).toMatch(/^WantedBy=timers.target$/m)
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
    expect(service.content).toMatch(/^WorkingDirectory=\/home\/alice\/\.beecodeai-v6-test1$/m)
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
    expect(service.content).toContain(
      '<key>WorkingDirectory</key>\n\t<string>/Users/alice/.beecodeai-v6</string>',
    )
  })

  it('builds the scheduled task definition for Windows', () => {
    const service = buildServiceInspection({
      platform: 'win32',
      deployment: 'v6',
      dataRoot: 'C:\\Users\\alice\\.beecodeai-v6',
      installRoot: 'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI-v6',
      desktopExecutable: join(
        'C:\\Users\\alice\\AppData\\Local\\BeeCodeAI-v6',
        'beecodeai-desktop.exe',
      ),
    })
    expect(service.kind).toBe('windows')
    expect(service.name).toBe('BeeCodeAI Daemon v6')
    expect(service.path).toBe('BeeCodeAI Daemon v6')
    expect(service.content).toContain('supervise-daemon')
    expect(service.content).toContain(
      join('C:\\Users\\alice\\AppData\\Local\\BeeCodeAI-v6', 'beecodeai-desktop.exe'),
    )
  })

  it('requires an install account on Linux', () => {
    expect(() =>
      buildServiceInspection({ platform: 'linux', deployment: 'v6', dataRoot: '/x/.beecodeai-v6' }),
    ).toThrow(/requires the install account/)
  })
})

describe('LinuxDesktopService', () => {
  interface Operation {
    kind: string
    path?: string
    mode?: number
    args?: string[]
  }

  function createDependencies(options: { existing?: Set<string> } = {}) {
    const operations: Operation[] = []
    const existing = options.existing ?? new Set<string>()
    const dependencies: LinuxDesktopServiceDependencies = {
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
    const result = await new LinuxDesktopService('v6', dependencies).install(input)

    expect(result).toEqual({
      binary: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      service: '/etc/systemd/system/beecodeai-desktop-v6.service',
      timer: '/etc/systemd/system/beecodeai-desktop-v6.timer',
      config: '/etc/beecodeai/beecodeai-desktop-v6.json',
    })
    expect(operations).toEqual([
      {
        kind: 'copy',
        path: `${input.sourceExecutable}->/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop`,
      },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-desktop-v6.service', mode: 0o644 },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-desktop-v6.timer', mode: 0o644 },
      { kind: 'write', path: '/etc/beecodeai/beecodeai-desktop-v6.json', mode: 0o600 },
      { kind: 'systemctl', args: ['daemon-reload'] },
      { kind: 'systemctl', args: ['enable', '--now', 'beecodeai-desktop-v6.timer'] },
    ])
  })

  it('writes files and disables the timer with start:false', async () => {
    const { operations, dependencies } = createDependencies()
    const result = await new LinuxDesktopService('v6', dependencies).install(input, {
      start: false,
    })

    expect(result).toEqual({
      binary: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      service: '/etc/systemd/system/beecodeai-desktop-v6.service',
      timer: '/etc/systemd/system/beecodeai-desktop-v6.timer',
      config: '/etc/beecodeai/beecodeai-desktop-v6.json',
    })
    expect(operations).toEqual([
      {
        kind: 'copy',
        path: `${input.sourceExecutable}->/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop`,
      },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-desktop-v6.service', mode: 0o644 },
      { kind: 'write', path: '/etc/systemd/system/beecodeai-desktop-v6.timer', mode: 0o644 },
      { kind: 'write', path: '/etc/beecodeai/beecodeai-desktop-v6.json', mode: 0o600 },
      { kind: 'systemctl', args: ['daemon-reload'] },
      { kind: 'systemctl', args: ['disable', '--now', 'beecodeai-desktop-v6.timer'] },
    ])
  })

  it('is idempotent when install runs twice', async () => {
    const { dependencies } = createDependencies()
    const service = new LinuxDesktopService('v6', dependencies)
    await service.install(input)
    await expect(service.install(input)).resolves.toMatchObject({
      timer: '/etc/systemd/system/beecodeai-desktop-v6.timer',
    })
  })

  it('uninstalls timer, unit, connection copy and binary copy', async () => {
    const { operations, dependencies, existing } = createDependencies()
    await new LinuxDesktopService('v6', dependencies).install(input)
    operations.length = 0

    await new LinuxDesktopService('v6', dependencies).uninstall()
    expect(existing.has(desktopTimerFile('v6'))).toBe(false)
    expect(existing.has(desktopServiceFile('v6'))).toBe(false)
    expect(existing.has(desktopConfigFile('v6'))).toBe(false)
    expect(operations).toEqual([
      { kind: 'sudo', args: ['systemctl', 'disable', '--now', 'beecodeai-desktop-v6.timer'] },
      {
        kind: 'removeFiles',
        args: [
          '/etc/systemd/system/beecodeai-desktop-v6.timer',
          '/etc/systemd/system/beecodeai-desktop-v6.service',
          '/etc/beecodeai/beecodeai-desktop-v6.json',
        ],
      },
      { kind: 'removeDirectory', path: '/usr/local/libexec/beecodeai-desktop-v6' },
      { kind: 'sudo', args: ['systemctl', 'daemon-reload'] },
    ])
  })

  it('is idempotent when uninstall runs on a clean host', async () => {
    const { operations, dependencies } = createDependencies()
    await new LinuxDesktopService('v6', dependencies).uninstall()
    expect(operations).toEqual([
      {
        kind: 'removeFiles',
        args: [
          '/etc/systemd/system/beecodeai-desktop-v6.timer',
          '/etc/systemd/system/beecodeai-desktop-v6.service',
          '/etc/beecodeai/beecodeai-desktop-v6.json',
        ],
      },
      { kind: 'sudo', args: ['systemctl', 'daemon-reload'] },
    ])
  })
})

describe('macOS host artifact paths', () => {
  it('uses the com.beecodeai.desktop.<deployment> label and system plist path', () => {
    expect(desktopLaunchDaemonLabel('v6')).toBe('com.beecodeai.desktop.v6.tick')
    expect(desktopLaunchDaemonPlistPath('v6')).toBe(
      '/Library/LaunchDaemons/com.beecodeai.desktop.v6.tick.plist',
    )
    expect(desktopLogName('v6')).toBe('beecodeai-desktop-v6')
  })
})

describe('generateDesktopLaunchDaemonPlist', () => {
  it('runs as root with RunAtLoad, StartInterval=10 and no KeepAlive', () => {
    const plist = generateDesktopLaunchDaemonPlist({
      executablePath: '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      dataRoot: '/Users/alice/.beecodeai-v6',
      deployment: 'v6',
      stdoutPath: '/Users/alice/.beecodeai-v6/logs/beecodeai-desktop-v6.out.log',
      stderrPath: '/Users/alice/.beecodeai-v6/logs/beecodeai-desktop-v6.err.log',
    })
    expect(plist).toContain('<key>Label</key>\n\t<string>com.beecodeai.desktop.v6.tick</string>')
    expect(plist).toContain('<key>RunAtLoad</key>\n\t<true/>')
    expect(plist).toContain('<key>StartInterval</key>\n\t<integer>10</integer>')
    expect(plist).not.toContain('KeepAlive')
    expect(plist).not.toContain('UserName')
    expect(plist).not.toContain('GroupName')
    expect(plist).toContain(
      '<string>/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop</string>\n\t\t<string>tick</string>\n\t\t<string>--data-root</string>\n\t\t<string>/Users/alice/.beecodeai-v6</string>',
    )
    expect(plist).toContain(
      '<key>WorkingDirectory</key>\n\t<string>/Users/alice/.beecodeai-v6</string>',
    )
    expect(plist).toContain('<key>PATH</key>\n\t\t\t<string>/usr/bin:/bin:/usr/sbin:/sbin</string>')
    expect(plist).not.toContain('BUN_FEATURE_FLAG_NO_ORPHANS')
    expect(plist).not.toContain('BEECODEAI_ENV')
  })
})

describe('MacOSDesktopService', () => {
  interface Operation {
    kind: string
    path?: string
    mode?: number
    args?: string[]
  }

  function createDependencies(existing: Set<string> = new Set()) {
    const operations: Operation[] = []
    const loaded = new Set<string>()
    const contents = new Map<string, string>()
    const failures: {
      failWrite: ((path: string, mode: number) => Error | null) | null
      failLaunchctl: ((args: string[]) => Error | null) | null
    } = { failWrite: null, failLaunchctl: null }
    const dependencies: MacOSDesktopServiceDependencies = {
      copyExecutable: async (source, destination) => {
        existing.add(dirname(destination))
        existing.add(destination)
        operations.push({ kind: 'copy', path: `${source}->${destination}` })
      },
      ensureSignature: async (executable) => {
        operations.push({ kind: 'codesign', path: executable })
      },
      writeRootFile: async (path, content, mode) => {
        const failure = failures.failWrite?.(path, mode)
        if (failure) throw failure
        existing.add(path)
        contents.set(path, content)
        operations.push({ kind: 'write', path, mode })
      },
      readRootFile: async (path) => (existing.has(path) ? (contents.get(path) ?? null) : null),
      runLaunchctl: async (args) => {
        operations.push({ kind: 'launchctl', args })
        const failure = failures.failLaunchctl?.(args)
        if (failure) throw failure
        const label = desktopLaunchDaemonLabel('v6')
        if (args[0] === 'bootstrap') loaded.add(label)
        if (args[0] === 'bootout') loaded.delete(label)
      },
      isLoaded: async (label) => loaded.has(label),
      removeFiles: async (paths) => {
        for (const path of paths) {
          existing.delete(path)
          contents.delete(path)
        }
        operations.push({ kind: 'removeFiles', args: paths })
      },
      removeDirectory: async (directory) => {
        for (const path of [...existing]) {
          if (path === directory || path.startsWith(`${directory}/`)) {
            existing.delete(path)
            contents.delete(path)
          }
        }
        operations.push({ kind: 'removeDirectory', path: directory })
      },
      exists: async (path) => existing.has(path),
    }
    return { operations, dependencies, existing, loaded, contents, failures }
  }

  const input = {
    dataRoot: '/Users/alice/.beecodeai-v6',
    home: '/Users/alice',
    sourceExecutable: '/Users/alice/.beecodeai-v6/bin/beecodeai',
    config: { ...SAMPLE_CONFIG, deployment: 'v6', dataRoot: '/Users/alice/.beecodeai-v6' },
  }
  // 升级目标用不同的 dataRoot/config：只有内容不同，restore 断言才能区分「恢复基线」与「留下新内容」。
  const inputB = {
    dataRoot: '/Users/alice/.beecodeai-v6-next',
    home: '/Users/alice',
    sourceExecutable: '/Users/alice/.beecodeai-v6/bin/beecodeai',
    config: { ...SAMPLE_CONFIG, deployment: 'v6', dataRoot: '/Users/alice/.beecodeai-v6-next' },
  }
  const plist = '/Library/LaunchDaemons/com.beecodeai.desktop.v6.tick.plist'
  const config = '/etc/beecodeai/beecodeai-desktop-v6.json'
  const binary = '/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop'

  it('installs the signed root binary, plist and connection copy, then bootstraps', async () => {
    const { operations, dependencies } = createDependencies()
    const result = await new MacOSDesktopService('v6', dependencies).install(input)

    expect(result).toEqual({ binary, plist, config, active: true })
    expect(operations).toEqual([
      { kind: 'copy', path: `${input.sourceExecutable}->${binary}` },
      { kind: 'codesign', path: binary },
      { kind: 'write', path: plist, mode: 0o644 },
      { kind: 'write', path: config, mode: 0o600 },
      { kind: 'launchctl', args: ['enable', 'system/com.beecodeai.desktop.v6.tick'] },
      { kind: 'launchctl', args: ['bootstrap', 'system', plist] },
    ])
  })

  it('boots out before bootstrap when install runs twice', async () => {
    const { operations, dependencies, loaded } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input)
    operations.length = 0

    await service.install(input)

    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(true)
    expect(operations).toEqual([
      { kind: 'copy', path: `${input.sourceExecutable}->${binary}` },
      { kind: 'codesign', path: binary },
      { kind: 'write', path: plist, mode: 0o644 },
      { kind: 'write', path: config, mode: 0o600 },
      { kind: 'launchctl', args: ['bootout', 'system', plist] },
      { kind: 'launchctl', args: ['enable', 'system/com.beecodeai.desktop.v6.tick'] },
      { kind: 'launchctl', args: ['bootstrap', 'system', plist] },
    ])
  })

  it('keeps the plist and disables the job with start:false', async () => {
    const { operations, dependencies, existing, loaded } = createDependencies()
    // 已加载的旧 job：start:false 先 bootout，再持久 disable；plist 保留给 start() 拉起。
    loaded.add('com.beecodeai.desktop.v6.tick')

    const result = await new MacOSDesktopService('v6', dependencies).install(input, {
      start: false,
    })

    expect(result).toEqual({ binary, plist, config, active: false })
    expect(existing.has(plist)).toBe(true)
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(false)
    expect(operations).toEqual([
      { kind: 'copy', path: `${input.sourceExecutable}->${binary}` },
      { kind: 'codesign', path: binary },
      { kind: 'write', path: plist, mode: 0o644 },
      { kind: 'write', path: config, mode: 0o600 },
      { kind: 'launchctl', args: ['bootout', 'system', plist] },
      { kind: 'launchctl', args: ['disable', 'system/com.beecodeai.desktop.v6.tick'] },
    ])
  })

  it('uninstalls the loaded job, root files and binary directory', async () => {
    const { operations, dependencies, existing } = createDependencies()
    await new MacOSDesktopService('v6', dependencies).install(input)
    operations.length = 0

    await new MacOSDesktopService('v6', dependencies).uninstall()

    expect(existing.has(plist)).toBe(false)
    expect(existing.has(config)).toBe(false)
    expect(existing.has(binary)).toBe(false)
    expect(existing.has(dirname(binary))).toBe(false)
    expect(operations).toEqual([
      { kind: 'launchctl', args: ['bootout', 'system', plist] },
      { kind: 'launchctl', args: ['enable', 'system/com.beecodeai.desktop.v6.tick'] },
      { kind: 'removeFiles', args: [plist, config] },
      { kind: 'removeDirectory', path: dirname(binary) },
    ])
  })

  it('re-enables the job when uninstalling after a start:false install', async () => {
    const { operations, dependencies } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input, { start: false })
    operations.length = 0

    await service.uninstall()

    expect(operations).toContainEqual({
      kind: 'launchctl',
      args: ['enable', 'system/com.beecodeai.desktop.v6.tick'],
    })
  })

  it('is idempotent when uninstall runs on a clean host', async () => {
    const { operations, dependencies } = createDependencies()
    await new MacOSDesktopService('v6', dependencies).uninstall()
    expect(operations).toEqual([
      { kind: 'launchctl', args: ['enable', 'system/com.beecodeai.desktop.v6.tick'] },
      { kind: 'removeFiles', args: [plist, config] },
    ])
  })

  it('rolls back the new plist and config when a fresh install fails at bootstrap', async () => {
    const { operations, dependencies, existing, loaded, failures } = createDependencies()
    failures.failLaunchctl = (args) =>
      args[0] === 'bootstrap' ? new Error('bootstrap failed') : null

    await expect(new MacOSDesktopService('v6', dependencies).install(input)).rejects.toThrow(
      /bootstrap failed/,
    )

    expect(existing.has(plist)).toBe(false)
    expect(existing.has(config)).toBe(false)
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(false)
    // 无旧安装 → 回滚不做第二次 bootstrap，只删掉新定义/配置。
    expect(
      operations.filter((op) => op.kind === 'launchctl' && op.args?.[0] === 'bootstrap'),
    ).toHaveLength(1)
  })

  it('restores the previous plist/config and reloads the previous job when an upgrade fails at bootstrap', async () => {
    const { dependencies, existing, loaded, contents, failures } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input)
    const oldPlist = contents.get(plist)
    const oldConfig = contents.get(config)
    expect(oldPlist).toBeTruthy()
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(true)

    let bootstrapCalls = 0
    failures.failLaunchctl = (args) => {
      if (args[0] !== 'bootstrap') return null
      bootstrapCalls += 1
      return bootstrapCalls === 1 ? new Error('bootstrap failed') : null
    }

    // 升级用不同的 dataRoot/config，恢复断言才能区分「恢复了基线」还是「留下了新内容」。
    await expect(service.install(inputB)).rejects.toThrow(/bootstrap failed/)

    expect(existing.has(plist)).toBe(true)
    expect(existing.has(config)).toBe(true)
    expect(contents.get(plist)).toBe(oldPlist)
    expect(contents.get(config)).toBe(oldConfig)
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(true)
    expect(bootstrapCalls).toBe(2)
  })

  it('keeps the previous job loaded and restores previous files when the connection config write fails', async () => {
    const { operations, dependencies, existing, loaded, contents, failures } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input)
    const oldPlist = contents.get(plist)
    const oldConfig = contents.get(config)
    operations.length = 0

    // one-shot：安装写 config 失败，回滚恢复写 config 成功；旧 job 未被 bootout。
    let configWrites = 0
    failures.failWrite = (path) => {
      if (path !== config) return null
      configWrites += 1
      return configWrites === 1 ? new Error('config write failed') : null
    }

    const error = await service.install(inputB).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toContain('config write failed')
    expect(error).not.toBeInstanceOf(AggregateError)
    expect((error as Error).message).not.toContain('rollback failed')
    // 旧 job 未被 bootout：回滚不得做 bootout/bootstrap（否则会 already loaded）。
    expect(operations.filter((op) => op.kind === 'launchctl')).toEqual([])
    expect(existing.has(plist)).toBe(true)
    expect(existing.has(config)).toBe(true)
    expect(contents.get(plist)).toBe(oldPlist)
    expect(contents.get(config)).toBe(oldConfig)
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(true)
  })

  it('removes the new plist when the connection config write fails on a fresh install', async () => {
    const { dependencies, existing, failures } = createDependencies()
    failures.failWrite = (path) => (path === config ? new Error('config write failed') : null)

    await expect(new MacOSDesktopService('v6', dependencies).install(input)).rejects.toThrow(
      /config write failed/,
    )

    expect(existing.has(plist)).toBe(false)
    expect(existing.has(config)).toBe(false)
  })

  it('restores the previous files and reloads the previous job when a start:false upgrade fails', async () => {
    const { dependencies, loaded, contents, failures } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input)
    const oldPlist = contents.get(plist)
    const oldConfig = contents.get(config)

    let bootstrapCalls = 0
    failures.failLaunchctl = (args) => {
      if (args[0] === 'disable') return new Error('disable failed')
      if (args[0] === 'bootstrap') bootstrapCalls += 1
      return null
    }

    await expect(service.install(inputB, { start: false })).rejects.toThrow(/disable failed/)

    expect(contents.get(plist)).toBe(oldPlist)
    expect(contents.get(config)).toBe(oldConfig)
    expect(loaded.has('com.beecodeai.desktop.v6.tick')).toBe(true)
    expect(bootstrapCalls).toBe(1)
  })

  it('throws an aggregate error when rollback restoration fails', async () => {
    const { dependencies, failures } = createDependencies()
    const service = new MacOSDesktopService('v6', dependencies)
    await service.install(input)

    let plistWrites = 0
    failures.failWrite = (path) => {
      if (path !== plist) return null
      plistWrites += 1
      return plistWrites >= 2 ? new Error('restore write failed') : null
    }
    failures.failLaunchctl = (args) =>
      args[0] === 'bootstrap' ? new Error('bootstrap failed') : null

    await expect(service.install(input)).rejects.toThrow(/rollback failed/)
  })
})

describe('macosDesktopLastError', () => {
  it('treats a zero exit code as no error', () => {
    expect(macosDesktopLastError('\tlast exit code = 0\n', 'old failure')).toBeNull()
  })

  it('treats a never-exited job as no error', () => {
    expect(macosDesktopLastError('\tlast exit code = (never exited)\n', 'stale')).toBeNull()
  })

  it('returns the last non-empty stderr line for a nonzero exit code', () => {
    expect(
      macosDesktopLastError(
        '\tlast exit code = 3\n',
        '\nfirst line\n download failed: HTTP 404 \n\n',
      ),
    ).toBe('download failed: HTTP 404')
  })

  it('解析结构化错误块取 message', () => {
    const stderr = [
      'code: EndpointUnreachable',
      'message: Unable to connect. Is the computer able to access the url?',
      'status: 503',
    ].join('\n')
    expect(macosDesktopLastError('\tlast exit code = 3\n', stderr)).toBe(
      'Unable to connect. Is the computer able to access the url?',
    )
  })

  it('falls back to the exit code when stderr is unavailable', () => {
    expect(macosDesktopLastError('\tlast exit code = 3\n', null)).toBe(
      'desktop run exited with code 3',
    )
  })

  it('returns null when the exit code cannot be parsed', () => {
    expect(macosDesktopLastError('state = running\n', 'boom')).toBeNull()
  })
})

describe('readMacOSDesktopStatus', () => {
  it('passes the deployment logs dir to readLastError and surfaces the value', () => {
    const calls: string[] = []
    const report = readMacOSDesktopStatus('v6', '/Users/alice/.beecodeai-v6', {
      isLaunchdJobLoaded: (label) => {
        calls.push(`loaded:${label}`)
        return true
      },
      readDesktopBuildId: (executable) => {
        calls.push(`build:${executable}`)
        return 'build-9'
      },
      readLastError: (label, logsDir) => {
        calls.push(`error:${label}:${logsDir}`)
        return 'download failed: HTTP 404'
      },
      exists: (path) => path.endsWith('beecodeai.bak'),
    })

    expect(report).toEqual({
      deployment: 'v6',
      unit: 'com.beecodeai.desktop.v6.tick',
      timer: 'com.beecodeai.desktop.v6.tick',
      timerActive: true,
      serviceActive: null,
      binaryBuildId: 'build-9',
      lastError: 'download failed: HTTP 404',
    })
    expect(calls).toEqual([
      'loaded:com.beecodeai.desktop.v6.tick',
      'build:/usr/local/libexec/beecodeai-desktop-v6/beecodeai-desktop',
      'error:com.beecodeai.desktop.v6.tick:/Users/alice/.beecodeai-v6/logs',
    ])
  })

  it('degrades lastError to null when the dependency cannot read it', () => {
    const report = readMacOSDesktopStatus('v6', '/Users/alice/.beecodeai-v6', {
      isLaunchdJobLoaded: () => false,
      readDesktopBuildId: () => null,
      readLastError: () => null,
      exists: () => false,
    })
    expect(report.lastError).toBeNull()
    expect(report.timerActive).toBe(false)
    expect(report.binaryBuildId).toBeNull()
  })
})

describe('linuxDesktopLastError', () => {
  it('picks the last application line and ignores systemd lifecycle noise', () => {
    const journal = [
      'connection config: /home/alice/.beecodeai-v6/daemon-config.json (user)',
      'desktop sync failed: EndpointUnreachable: Unable to connect (attempts=2)',
      '错误: Unable to connect. Is the computer able to access the url?',
      'beecodeai-desktop-v6.service: Main process exited, code=exited, status=1/FAILURE',
      'beecodeai-desktop-v6.service: Failed with result exit-code.',
      'Failed to start beecodeai-desktop-v6.service - BeeCodeAI Desktop.',
    ].join('\n')
    expect(linuxDesktopLastError('exit-code', journal)).toBe(
      '错误: Unable to connect. Is the computer able to access the url?',
    )
  })

  it('解析结构化错误块并忽略其后的 systemd 噪声', () => {
    const journal = [
      'code: EndpointUnreachable',
      'message: Unable to connect. Is the computer able to access the url?',
      'status: 503',
      'beecodeai-desktop-v6.service: Main process exited, code=exited, status=1/FAILURE',
      'beecodeai-desktop-v6.service: Failed with result exit-code.',
      'Failed to start beecodeai-desktop-v6.service - BeeCodeAI Desktop.',
    ].join('\n')
    expect(linuxDesktopLastError('exit-code', journal)).toBe(
      'Unable to connect. Is the computer able to access the url?',
    )
  })

  it('returns null on success or an empty Result', () => {
    expect(linuxDesktopLastError('success', 'whatever')).toBeNull()
    expect(linuxDesktopLastError('', 'whatever')).toBeNull()
  })

  it('falls back to the Result when every journal line is systemd noise', () => {
    const journal = [
      'beecodeai-desktop-v6.service: Main process exited, code=exited, status=1/FAILURE',
      'Failed to start beecodeai-desktop-v6.service - BeeCodeAI Desktop.',
    ].join('\n')
    expect(linuxDesktopLastError('exit-code', journal)).toBe('desktop run result: exit-code')
  })
})
