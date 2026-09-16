import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

const libPath = new URL('./codebuddy-daemon-api-lib.mjs', import.meta.url).href
const temporaryDirectories: string[] = []

function writeRuntimeState(port: number): string {
  const dir = mkdtempSync(join(tmpdir(), 'beecodeai-dev-runtime-'))
  temporaryDirectories.push(dir)
  const path = join(dir, 'daemon.runtime.json')
  writeFileSync(
    path,
    JSON.stringify({ port, instanceId: 'dev', pid: 1, buildId: 'dev', startedAt: 0 }),
  )
  return path
}

afterEach(() => {
  for (const dir of temporaryDirectories.splice(0)) rmSync(dir, { recursive: true, force: true })
})

describe('CodeBuddy daemon API e2e script helpers', () => {
  it('reads the OS-assigned dev port from daemon.runtime.json', async () => {
    const { buildConfig } = await import(libPath)

    const config = buildConfig({}, writeRuntimeState(45678))

    expect(config.daemonUrl).toBe('http://127.0.0.1:45678')
    expect(config.wsUrl).toBe('ws://127.0.0.1:45678/ws/stream')
  })

  it('accepts an explicit random dev port and rejects a missing default', async () => {
    const { buildConfig } = await import(libPath)

    expect(buildConfig({ DAEMON_URL: 'http://127.0.0.1:45679' }).daemonUrl).toBe(
      'http://127.0.0.1:45679',
    )
    expect(() => buildConfig({}, '/nonexistent/beecodeai/daemon.runtime.json')).toThrow(
      /DAEMON_URL is required/,
    )
  })

  it('rejects production daemon ports by default', async () => {
    const { buildConfig } = await import(libPath)

    expect(() => buildConfig({ DAEMON_URL: 'http://127.0.0.1:9688' })).toThrow(/production/i)
    expect(() => buildConfig({ DAEMON_URL: 'http://127.0.0.1:9689' })).toThrow(/production/i)
    expect(() => buildConfig({ DAEMON_URL: 'http://127.0.0.1:9690' })).toThrow(/production/i)
  })

  it('rejects remote daemon URLs unless explicitly allowed', async () => {
    const { buildConfig } = await import(libPath)

    expect(() => buildConfig({ DAEMON_URL: 'http://192.0.2.12:9628' })).toThrow(/local/i)
    expect(
      buildConfig({ DAEMON_URL: 'http://192.0.2.12:9628', ALLOW_REMOTE_DAEMON_E2E: '1' })
        .daemonUrl,
    ).toBe('http://192.0.2.12:9628')
  })

  it('rejects daemon status that points at production env', async () => {
    const { assertSafeDaemonStatus } = await import(libPath)

    expect(() => assertSafeDaemonStatus({ env: 'v4' })).toThrow(/production/i)
    expect(() => assertSafeDaemonStatus({ env: 'v5' })).toThrow(/production/i)
    expect(() => assertSafeDaemonStatus({ env: 'v6' })).toThrow(/production/i)
    expect(() => assertSafeDaemonStatus({ env: 'prod' })).toThrow(/production/i)
    expect(() => assertSafeDaemonStatus({ env: 'dev' })).not.toThrow()
  })

  it('builds a human-authored trigger comment so self-echo filtering cannot drop it', async () => {
    const { buildTriggerCommentParams } = await import(libPath)

    expect(buildTriggerCommentParams({ taskId: 1013, agentId: 603396, content: 'ping' })).toEqual({
      taskId: 1013,
      authorId: 613681,
      authorType: 'human',
      content: '[@603396](mention://agent/603396) ping',
    })
  })

  it('detects the interrupt terminal result from websocket events', async () => {
    const { hasInterruptedResult } = await import(libPath)

    expect(
      hasInterruptedResult([
        { type: 'SDKMessage', data: { type: 'result', terminal_reason: 'aborted_streaming' } },
      ]),
    ).toBe(true)
    expect(hasInterruptedResult([{ type: 'SDKMessage', data: { type: 'assistant' } }])).toBe(false)
  })
})
