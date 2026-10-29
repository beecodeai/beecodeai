import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import {
  buildDeepSeekHarnessSpawnOptions,
  DeepSeekHarnessClient,
} from '../../../src/runtime/deepseekharness/client-connection'

function makeProc() {
  const proc = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stdin: PassThrough
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    kill: ReturnType<typeof vi.fn>
  }
  proc.stdout = new PassThrough()
  proc.stdin = new PassThrough()
  proc.exitCode = null
  proc.signalCode = null
  proc.kill = vi.fn(() => true)
  return proc
}

function collectRequests(proc: EventEmitter & { stdin: PassThrough }) {
  const requests: Array<Record<string, any>> = []
  proc.stdin.on('data', (chunk) => {
    for (const line of String(chunk).split('\n')) {
      if (line.trim().length > 0) requests.push(JSON.parse(line))
    }
  })
  return requests
}

describe('DeepSeek Harness spawn contract', () => {
  it('keeps the key out of argv and disables telemetry in the child environment', () => {
    const secret = 'secret-canary'
    const result = buildDeepSeekHarnessSpawnOptions({
      env: { HOME: '/home/user', PATH: '/usr/bin' },
      workdir: '/workspace',
      product: { kind: 'npm', executable: '/usr/bin/dsh', nodeExecutable: '/usr/bin/node' },
      patchPath: '/private/launch.yml',
      apiKey: secret,
    })

    expect(result.args).toEqual(['--profile', 'acp', '--patch', '/private/launch.yml'])
    expect(result.executable).toBe('/usr/bin/dsh')
    expect(result.args.join(' ')).not.toContain(secret)
    expect(result.cwd).toBe('/workspace')
    expect(result.env).toEqual({
      HOME: '/home/user',
      PATH: '/usr/bin',
      DSH_BEECODEAI_API_KEY: secret,
      DSH_TELEMETRY_DISABLED: '1',
    })
    expect(result.env).not.toHaveProperty('DSH_HOME')
  })

  it('runs a POSIX dsh bin symlink through the engine Node and its real JS entry', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-spawn-'))
    try {
      const entry = join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
      mkdirSync(dirname(entry), { recursive: true })
      writeFileSync(entry, '#!/usr/bin/env node\n')
      const shim = join(dir, 'bin', 'dsh')
      mkdirSync(dirname(shim), { recursive: true })
      symlinkSync(entry, shim)

      const result = buildDeepSeekHarnessSpawnOptions({
        env: { HOME: '/home/user', PATH: '/usr/bin' },
        workdir: '/workspace',
        product: { kind: 'npm', executable: shim, nodeExecutable: '/usr/bin/node' },
        patchPath: '/private/launch.yml',
      })

      expect(result.executable).toBe('/usr/bin/node')
      expect(result.args).toEqual([entry, '--profile', 'acp', '--patch', '/private/launch.yml'])
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it.each(['dsh.cmd', 'dsh.BAT'])(
    'runs the Windows npm shim through its real Node CLI for %s',
    (shim) => {
      const result = buildDeepSeekHarnessSpawnOptions({
        env: { PATH: 'C:\\Program Files\\nodejs' },
        workdir: 'C:\\workspace',
        product: {
          kind: 'npm',
          executable: `C:\\Users\\tester\\AppData\\Roaming\\npm\\${shim}`,
          nodeExecutable: 'C:\\Program Files\\nodejs\\node.exe',
        },
        patchPath: 'C:\\private\\launch.yml',
        apiKey: 'secret-canary',
      })

      expect(result.executable).toBe('C:\\Program Files\\nodejs\\node.exe')
      expect(result.args).toEqual([
        'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js',
        '--profile',
        'acp',
        '--patch',
        'C:\\private\\launch.yml',
      ])
      expect(result.args.join(' ')).not.toContain('secret-canary')
    },
  )

  it('spawns the official desktop app as Node and hides the console window', () => {
    const entry =
      'C:\\Users\\tester\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\node_modules\\@deepseek-ai\\dsh-desktop-host\\lib\\cli.js'
    const result = buildDeepSeekHarnessSpawnOptions({
      env: { HOME: 'C:\\Users\\tester' },
      workdir: 'C:\\workspace',
      product: {
        kind: 'desktop',
        executable:
          'C:\\Users\\tester\\AppData\\Local\\Programs\\DeepSeek Harness\\DeepSeek Harness.exe',
        entry,
        env: { ELECTRON_RUN_AS_NODE: '1' },
      },
      patchPath: 'C:\\private\\launch.yml',
      apiKey: 'secret-canary',
    })

    expect(result.executable).toContain('DeepSeek Harness.exe')
    expect(result.args).toEqual([
      '--expose-internals',
      entry,
      '--profile',
      'acp',
      '--patch',
      'C:\\private\\launch.yml',
    ])
    expect(result.windowsHide).toBe(true)
    expect(result.env.ELECTRON_RUN_AS_NODE).toBe('1')
    expect(result.args.join(' ')).not.toContain('secret-canary')
  })
})

describe('DeepSeekHarnessClient', () => {
  it('round-trips an NDJSON JSON-RPC request', async () => {
    const proc = makeProc()
    const requests = collectRequests(proc as never)
    const client = new DeepSeekHarnessClient(proc as never)

    const promise = client.request('initialize', { provider: 'route' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    expect(requests[0]).toMatchObject({
      jsonrpc: '2.0',
      method: 'initialize',
      params: { provider: 'route' },
    })

    proc.stdout.write(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: requests[0].id,
        result: { capabilities: { resume: true } },
      })}\n`,
    )
    await expect(promise).resolves.toEqual({ capabilities: { resume: true } })
  })

  it('rejects with a typed RPC error carrying the stable code', async () => {
    const proc = makeProc()
    const requests = collectRequests(proc as never)
    const client = new DeepSeekHarnessClient(proc as never)

    const promise = client.request('session/resume', { sessionId: 'missing' })
    await vi.waitFor(() => expect(requests).toHaveLength(1))
    proc.stdout.write(
      `${JSON.stringify({
        id: requests[0].id,
        error: { code: -32011, message: 'session not found' },
      })}\n`,
    )
    await expect(promise).rejects.toMatchObject({
      name: 'DeepSeekHarnessRpcError',
      code: -32011,
      message: 'session not found',
    })
  })

  it('dispatches method-only notifications', async () => {
    const proc = makeProc()
    const client = new DeepSeekHarnessClient(proc as never)
    const received: Array<Record<string, any>> = []
    client.onNotification((notification) => received.push(notification))

    proc.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'input.consumed', params: { inputId: 'evt:1' } }) +
        '\n',
    )
    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(received[0]).toEqual({ method: 'input.consumed', params: { inputId: 'evt:1' } })
  })

  it('rejects pending requests and notifies close on process death', async () => {
    const proc = makeProc()
    const client = new DeepSeekHarnessClient(proc as never)
    const closes: Array<Error | undefined> = []
    client.onClose((error) => closes.push(error))

    const promise = client.request('session/prompt', {})
    proc.emit('exit', 1, null)

    await expect(promise).rejects.toThrow('dsh 进程退出')
    expect(closes).toHaveLength(1)
    expect(closes[0]).toBeInstanceOf(Error)
  })
})
