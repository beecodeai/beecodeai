import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { runCli } from '../../src/cli/run-cli'

const temporaryDirectories: string[] = []

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true })
  }
})

const linuxOnly = it.skipIf(process.platform !== 'linux')

describe('daemon inspect command', () => {
  linuxOnly('returns buildId and the deployment service definition as JSON', async () => {
    const base = mkdtempSync(join(tmpdir(), 'beecodeai-inspect-'))
    temporaryDirectories.push(base)
    const dataRoot = join(base, '.beecodeai-v6-inspect')
    mkdirSync(dataRoot)

    const result = await runCli({
      argv: ['daemon', 'inspect', '--data-root', dataRoot, '--json'],
      env: {},
      platform: 'linux',
    })

    expect(result.exitCode).toBe(0)
    expect(result.stderr).toBe('')
    const payload = JSON.parse(result.stdout) as {
      buildId: string
      service: { kind: string; name: string; path: string; content: string }
    }
    expect(payload.service.kind).toBe('systemd')
    expect(payload.service.name).toBe('beecodeai-daemon-v6-inspect')
    expect(payload.service.path).toBe('/etc/systemd/system/beecodeai-daemon-v6-inspect.service')
    expect(payload.service.content).toContain(`${dataRoot}/bin/beecodeai`)
    expect(payload.service.content).toContain('"daemon" "run"')
  })

  linuxOnly('fails when --data-root is missing', async () => {
    const result = await runCli({
      argv: ['daemon', 'inspect', '--json'],
      env: {},
      platform: 'linux',
    })
    expect(result.exitCode).toBe(1)
  })

  linuxOnly('fails when the data root does not exist', async () => {
    const result = await runCli({
      argv: ['daemon', 'inspect', '--data-root', '/nonexistent/.beecodeai-v6', '--json'],
      env: {},
      platform: 'linux',
    })
    expect(result.exitCode).toBe(1)
  })
})
