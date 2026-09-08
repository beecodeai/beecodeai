import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { runCli } from '../../src/cli/run-cli'

const mocks = vi.hoisted(() => ({
  install: vi.fn(async () => ({ service: 'BeeCodeAI Daemon v6', active: true })),
}))

vi.mock('../../src/cli/daemon-service-windows', () => ({
  createWindowsDaemonService: () => ({ install: mocks.install }),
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
})
