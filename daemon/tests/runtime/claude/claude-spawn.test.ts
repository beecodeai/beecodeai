import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  createClaudeCodeSpawner,
  type SpawnProcess,
} from '../../../src/runtime/claude/claude-spawn'
import { CLAUDE_API_KEY_HELPER_ENV } from '../../../src/runtime/claude/options-constants'

function fakeChild(): ChildProcessWithoutNullStreams {
  const events = new EventEmitter()
  return Object.assign(events, {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null,
    kill: vi.fn(() => true),
  }) as unknown as ChildProcessWithoutNullStreams
}

describe('createClaudeCodeSpawner', () => {
  it('checks the final SDK args and keeps the helper secret only in spawn env', () => {
    const child = fakeChild()
    const spawnProcess = vi.fn(() => child) as unknown as SpawnProcess
    const spawner = createClaudeCodeSpawner(vi.fn(), '/controlled/helper', spawnProcess)
    const signal = new AbortController().signal
    const secret = 'fixed-provider-canary'

    spawner({
      command: '/usr/bin/node',
      args: [
        'claude.js',
        '--settings',
        '{"apiKeyHelper":"/controlled/helper","env":{"ANTHROPIC_AUTH_TOKEN":"","ANTHROPIC_API_KEY":""}}',
      ],
      cwd: '/workspace',
      env: { PATH: '/usr/bin', [CLAUDE_API_KEY_HELPER_ENV]: secret },
      signal,
    })

    const [command, args, options] = spawnProcess.mock.calls[0]!
    expect(command).toBe('/usr/bin/node')
    expect(args.join('\0')).not.toContain(secret)
    expect(options.env[CLAUDE_API_KEY_HELPER_ENV]).toBe(secret)
    expect(options.signal).toBe(signal)
    expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe'])
  })

  it.each([
    [['--settings', '{}'], 'auth boundary'],
    [['--settings', '{'], 'invalid settings JSON'],
    [['--settings', '{}', '--settings', '{}'], 'invalid settings boundary'],
  ] as const)('fails closed on malformed final settings args %#', (args, message) => {
    const spawnProcess = vi.fn(() => fakeChild()) as unknown as SpawnProcess
    const spawner = createClaudeCodeSpawner(vi.fn(), '/controlled/helper', spawnProcess)
    expect(() =>
      spawner({
        command: 'claude',
        args: [...args],
        env: { [CLAUDE_API_KEY_HELPER_ENV]: 'fixed-provider-canary' },
        signal: new AbortController().signal,
      }),
    ).toThrow(message)
    expect(spawnProcess).not.toHaveBeenCalled()
  })

  it('fails closed before spawn if final SDK args contain the helper secret', () => {
    const spawnProcess = vi.fn(() => fakeChild()) as unknown as SpawnProcess
    const spawner = createClaudeCodeSpawner(vi.fn(), '/controlled/helper', spawnProcess)
    expect(() =>
      spawner({
        command: 'claude',
        args: ['--settings', 'fixed-provider-canary'],
        env: { [CLAUDE_API_KEY_HELPER_ENV]: 'fixed-provider-canary' },
        signal: new AbortController().signal,
      }),
    ).toThrow('authentication data')
    expect(spawnProcess).not.toHaveBeenCalled()
  })
})
