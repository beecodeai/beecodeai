import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode } from '@toon-format/toon'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli/run-cli'

const mocks = vi.hoisted(() => ({
  install: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: true })),
  start: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: true })),
  stop: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: false })),
  restart: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: true })),
  uninstall: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: false })),
}))

vi.mock('../../src/cli/daemon-service-windows', () => ({
  createWindowsDaemonService: () => ({
    install: mocks.install,
    start: mocks.start,
    stop: mocks.stop,
    restart: mocks.restart,
    uninstall: mocks.uninstall,
  }),
}))

const temporaryDirectories: string[] = []

function encodeInstallConfig(value: object): string {
  return `beecodeai_${Buffer.from(JSON.stringify(value)).toString('base64url')}`
}

afterEach(async () => {
  mocks.install.mockClear()
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
  )
})

describe('daemon install command', () => {
  it('keeps CliRuntime bound while enrolling the computer', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)
    const requests: Request[] = []
    const result = await runCli({
      argv: [
        'daemon',
        'install',
        '--deployment',
        'v6',
        '--config',
        encodeInstallConfig({
          serverUrl: 'https://server.example.test',
          computerId: 248727,
          enrollmentCode: 'AB7KM3Q9X2P4',
        }),
      ],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
      fetch: async (input, init) => {
        const request = new Request(input, init)
        requests.push(request)
        return Response.json({
          computerId: 248727,
          serverUrl: 'https://server.example.test',
          computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    expect(result.requests).toEqual([
      {
        url: 'https://server.example.test/api/daemon/computer/enroll',
        method: 'POST',
      },
    ])
    expect(requests).toHaveLength(1)
    expect(requests[0].headers.get('authorization')).toBe('Bearer AB7KM3Q9X2P4')
    expect(await requests[0].json()).toEqual({ computerId: 248727 })
    expect(mocks.install).toHaveBeenCalledOnce()
    expect(JSON.parse(await readFile(join(dataRoot, 'daemon-config.json'), 'utf8'))).toEqual({
      computerId: 248727,
      serverUrl: 'https://server.example.test',
      computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    })
  })

  it('installs without starting when no configuration exists', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
      fetch: vi.fn(async () => {
        throw new Error('unexpected enrollment')
      }),
    })

    expect(result.exitCode).toBe(0)
    expect(result.requests).toEqual([])
    expect(mocks.install).toHaveBeenCalledWith({
      start: false,
      waitForHealth: false,
      enable: false,
    })
    await expect(readFile(join(dataRoot, 'daemon-config.json'), 'utf8')).rejects.toMatchObject({
      code: 'ENOENT',
    })
  })

  it('preserves an existing valid configuration without enrolling again', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)
    const configPath = join(dataRoot, 'daemon-config.json')
    const existing = {
      computerId: 248727,
      serverUrl: 'https://server.example.test',
      computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    }
    await writeFile(configPath, `${JSON.stringify(existing)}\n`, { mode: 0o600 })

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
      fetch: vi.fn(async () => {
        throw new Error('unexpected enrollment')
      }),
    })

    expect(result.exitCode).toBe(0)
    expect(result.requests).toEqual([])
    expect(mocks.install).toHaveBeenCalledWith({ start: true, waitForHealth: false, enable: true })
    expect(await readFile(configPath, 'utf8')).toBe(`${JSON.stringify(existing)}\n`)
  })

  it('does not start the service with --no-start even when a configuration exists', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)
    const configPath = join(dataRoot, 'daemon-config.json')
    const existing = {
      computerId: 248727,
      serverUrl: 'https://server.example.test',
      computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    }
    await writeFile(configPath, `${JSON.stringify(existing)}\n`, { mode: 0o600 })

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6', '--no-start'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
      fetch: vi.fn(async () => {
        throw new Error('unexpected enrollment')
      }),
    })

    expect(result.exitCode).toBe(0)
    expect(result.requests).toEqual([])
    expect(mocks.install).toHaveBeenCalledWith({ start: false, waitForHealth: false, enable: true })
    expect(await readFile(configPath, 'utf8')).toBe(`${JSON.stringify(existing)}\n`)
  })

  it('fails without changing service state when an existing configuration is invalid', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)
    await writeFile(join(dataRoot, 'daemon-config.json'), '{bad json\n', { mode: 0o600 })

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('现有 Daemon 配置无效')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('rejects an explicitly empty install config instead of treating it as omitted', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6', '--config', ''],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('install config must start with beecodeai_')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('installs a non-default deployment without an explicit --port', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6-test1'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(0)
    expect(mocks.install).toHaveBeenCalledWith({
      start: false,
      waitForHealth: false,
      enable: false,
    })
  })

  it('installs the Windows service with a config', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: [
        'daemon',
        'install',
        '--deployment',
        'v6',
        '--config',
        encodeInstallConfig({
          serverUrl: 'https://server.example.test',
          computerId: 248727,
          enrollmentCode: 'AB7KM3Q9X2P4',
        }),
      ],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
      fetch: async () =>
        Response.json({
          computerId: 248727,
          serverUrl: 'https://server.example.test',
          computerToken: '248727.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
        }),
    })

    expect(result.exitCode).toBe(0)
    expect(mocks.install).toHaveBeenCalledWith()
  })

  it('rejects reserved deployment codes', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'dev', '--port', '9701'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('reserved deployment code')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('accepts an explicit deployment with a port', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      // acceptance 是验收环境的部署代号：不再是保留字，必须能装。
      argv: ['daemon', 'install', '--deployment', 'acceptance', '--port', '9701'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(0)
    expect(mocks.install).toHaveBeenCalledWith({
      start: false,
      waitForHealth: false,
      enable: false,
    })
  })

  it('requires an explicit deployment outside Windows', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'linux',
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('缺少 --deployment')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('refuses a source invocation on Linux before attempting self-escalation', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: dataRoot },
      platform: 'linux',
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('发布包内的 beecodeai 二进制')
    expect(mocks.install).not.toHaveBeenCalled()
  })

  it('falls back to BEECODEAI_ENV for the Windows Desktop installer', async () => {
    const dataRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'install'],
      env: { BEECODEAI_DIR: dataRoot, BEECODEAI_ENV: 'v6' },
      platform: 'win32',
    })

    expect(result.exitCode).toBe(0)
    expect(mocks.install).toHaveBeenCalledWith({
      start: false,
      waitForHealth: false,
      enable: false,
    })
  })

  it('默认输出 TOON，--json 输出同一个对象的 JSON', async () => {
    const plainRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    const jsonRoot = await mkdtemp(join(tmpdir(), 'beecodeai-daemon-install-command-'))
    temporaryDirectories.push(plainRoot, jsonRoot)

    const plain = await runCli({
      argv: ['daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: plainRoot },
      platform: 'win32',
    })
    const json = await runCli({
      argv: ['--json', 'daemon', 'install', '--deployment', 'v6'],
      env: { BEECODEAI_DIR: jsonRoot },
      platform: 'win32',
    })

    expect(plain.exitCode).toBe(0)
    expect(json.exitCode).toBe(0)
    const expected = { service: 'BeeCodeAI Daemon v6', active: true }
    expect(plain.stdout.trim().startsWith('{')).toBe(false)
    expect(decode(plain.stdout.trim())).toEqual(expected)
    expect(JSON.parse(json.stdout)).toEqual(expected)
  })

  it('动作命令默认输出 TOON，--json 输出同一个对象的 JSON', async () => {
    const commands = [
      ['start', { service: 'BeeCodeAI Daemon v6', active: true }],
      ['stop', { service: 'BeeCodeAI Daemon v6', active: false }],
      ['restart', { service: 'BeeCodeAI Daemon v6', active: true }],
      ['uninstall', { service: 'BeeCodeAI Daemon v6', active: false }],
    ] as const

    for (const [command, expected] of commands) {
      const plain = await runCli({
        argv: ['daemon', command],
        env: { BEECODEAI_ENV: 'v6' },
        platform: 'win32',
      })
      const json = await runCli({
        argv: ['--json', 'daemon', command],
        env: { BEECODEAI_ENV: 'v6' },
        platform: 'win32',
      })

      expect(plain.exitCode).toBe(0)
      expect(json.exitCode).toBe(0)
      expect(plain.stdout.trim().startsWith('{')).toBe(false)
      expect(decode(plain.stdout.trim())).toEqual(expected)
      expect(JSON.parse(json.stdout)).toEqual(expected)
    }
  })
})
