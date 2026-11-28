import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CcusageUnavailableError, createCcusageRunner } from '../../src/services/ccusage-runner'

function createChildProcess() {
  const events = new EventEmitter()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const kill = vi.fn(() => true)
  return {
    child: Object.assign(events, { stdout, stderr, kill }),
    stdout,
    stderr,
    kill,
    close(code: number | null, signal: NodeJS.Signals | null = null) {
      events.emit('close', code, signal)
    },
    error(error: Error) {
      events.emit('error', error)
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createCcusageRunner', () => {
  it('spawns ccusage directly with the cached login environment', async () => {
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({
      spawnCommand,
      getEnvironment: vi.fn(async () => ({ PATH: '/login/bin' })),
    })

    const result = runner('claude', 'daily', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })
    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    expect(spawnCommand).toHaveBeenCalledWith(
      'ccusage',
      expect.arrayContaining(['claude', 'daily', '--offline', '--json']),
      expect.objectContaining({ env: { PATH: '/login/bin' }, shell: false }),
    )
    process.stdout.end('{"daily":[]}')
    process.close(0)
    await expect(result).resolves.toEqual({ daily: [] })
  })

  it('runs the login-PATH ccusage product with fixed offline JSON arguments', async () => {
    const execute = vi.fn(async () => '{"daily":[],"totals":null}')
    const runner = createCcusageRunner({
      execute,
      timeoutMs: 15_000,
    })

    await expect(
      runner('claude', 'daily', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).resolves.toEqual({ daily: [], totals: null })

    expect(execute).toHaveBeenCalledWith(
      'ccusage',
      [
        'claude',
        'daily',
        '--since',
        '2026-07-27',
        '--until',
        '2026-08-02',
        '--timezone',
        'Asia/Shanghai',
        '--offline',
        '--no-cost',
        '--json',
      ],
      15_000,
    )
  })

  it('maps runtimeType ids to ccusage subcommands', async () => {
    const execute = vi.fn(async (_command: string, _args: string[]) => '{"daily":[],"totals":null}')
    const runner = createCcusageRunner({ execute })
    const range = { since: '2026-07-27', until: '2026-08-02', timezone: 'Asia/Shanghai' }

    await runner('qwencode', 'daily', range)
    await runner('kimicode', 'daily', range)
    await runner('claude', 'daily', range)

    expect(execute.mock.calls.map(([, args]) => args[0])).toEqual(['qwen', 'kimi', 'claude'])
  })

  it('passes the product session store and the user pi store to the pi source', async () => {
    const execute = vi.fn(async () => '{"daily":[],"totals":null}')
    const runner = createCcusageRunner({
      execute,
      piPaths: ['/data/daemon/session-stores', '/home/u/.pi/agent/sessions'],
    })

    await runner('pi', 'daily', {
      since: '2026-11-21',
      until: '2026-11-27',
      timezone: 'Asia/Shanghai',
    })

    expect(execute).toHaveBeenCalledWith(
      'ccusage',
      [
        'pi',
        'daily',
        '--since',
        '2026-11-21',
        '--until',
        '2026-11-27',
        '--timezone',
        'Asia/Shanghai',
        '--offline',
        '--no-cost',
        '--json',
        '--pi-path',
        '/data/daemon/session-stores,/home/u/.pi/agent/sessions',
      ],
      15_000,
    )
  })

  it('classifies a missing login-PATH product as unavailable', async () => {
    const runner = createCcusageRunner({
      execute: async () => {
        throw new CcusageUnavailableError('ccusage is not installed')
      },
    })

    await expect(
      runner('claude', 'daily', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).rejects.toBeInstanceOf(CcusageUnavailableError)
  })

  it('reports invalid JSON from ccusage instead of hiding it', async () => {
    const runner = createCcusageRunner({
      execute: async () => 'not json',
    })

    await expect(
      runner('codex', 'session', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).rejects.toThrow('ccusage codex session returned invalid JSON')
  })

  it('includes the selected end date in Claude session reports', async () => {
    const execute = vi.fn(async () => '{"sessions":[],"totals":null}')
    const runner = createCcusageRunner({ execute })

    await runner('claude', 'session', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })

    expect(execute).toHaveBeenCalledWith(
      'ccusage',
      expect.arrayContaining(['--until', '2026-08-03']),
      15_000,
    )
  })

  it('terminates ccusage and reports a timeout', async () => {
    vi.useFakeTimers()
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({
      spawnCommand,
      timeoutMs: 25,
    })

    const result = expect(
      runner('claude', 'daily', {
        since: '2026-07-27',
        until: '2026-08-02',
        timezone: 'Asia/Shanghai',
      }),
    ).rejects.toThrow('ccusage timed out after 25ms')
    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    await vi.advanceTimersByTimeAsync(25)

    await result
    expect(process.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('terminates ccusage when stdout exceeds the configured limit', async () => {
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({
      spawnCommand,
    })
    const result = runner('codex', 'session', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })

    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    process.stdout.write(Buffer.alloc(32 * 1024 * 1024 + 1))

    await expect(result).rejects.toThrow('ccusage output exceeded 32 MiB')
    expect(process.kill).toHaveBeenCalledWith('SIGTERM')
  })

  it('includes stderr when ccusage exits with a non-zero code', async () => {
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({
      spawnCommand,
    })
    const result = runner('claude', 'session', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })

    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    process.stderr.write('bad input')
    process.close(2)

    await expect(result).rejects.toThrow('ccusage exited with code 2: bad input')
  })

  it('reports an error emitted while spawning ccusage', async () => {
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({
      spawnCommand,
    })
    const result = runner('codex', 'daily', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })

    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    process.error(new Error('spawn failed'))

    await expect(result).rejects.toThrow('spawn failed')
  })

  it('classifies a missing directly spawned ccusage executable as unavailable', async () => {
    const process = createChildProcess()
    const spawnCommand = vi.fn(() => process.child)
    const runner = createCcusageRunner({ spawnCommand })
    const result = runner('codex', 'daily', {
      since: '2026-07-27',
      until: '2026-08-02',
      timezone: 'Asia/Shanghai',
    })
    await vi.waitFor(() => expect(spawnCommand).toHaveBeenCalledOnce())
    const error = Object.assign(new Error('spawn ccusage ENOENT'), { code: 'ENOENT' })
    process.error(error)

    await expect(result).rejects.toBeInstanceOf(CcusageUnavailableError)
  })
})
