import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import type { RuntimeContextUsageResult } from '../../src/runtime/interface'
import { SessionRegistry } from '../../src/session/registry'
import type { PreparedRuntime } from '../../src/session-manager/session-manager'
import { SessionManager } from '../../src/session-manager/session-manager'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const transports: DaemonTransport[] = []
const dirs: string[] = []
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
})

async function start(
  runtime: PreparedRuntime,
  options: {
    deadlineMs?: number
    gitStatus?: () => Promise<unknown>
    workdir?: (
      sessionId: string,
      relationship?: { session_id: string; task_id: string; agent_id: string },
    ) => Promise<string>
    cleanupAssets?: () => Promise<{
      managedRoot: string
      storePath: string
      wrapperPath: string
      workdirReferencePath: string
      workdirDeletePath: string
      eventCachePath: string
      materializationPath: string
    }>
  } = {},
) {
  const registry = new SessionRegistry({ idleTimeoutMs: 0 })
  const manager = new SessionManager({
    prepare: async () => runtime,
    operationDeadlineMs: options.deadlineMs ?? 50,
    resolveGitStatus: options.gitStatus ? async () => options.gitStatus!() : undefined,
    resolveWorkdir: options.workdir
      ? async (sessionId, relationship) => options.workdir!(sessionId, relationship)
      : undefined,
    resolveCleanupAssets: options.cleanupAssets ? async () => options.cleanupAssets!() : undefined,
  })
  await manager.ensure({ session_id: 's1', task_id: 't1', agent_id: 'a1' })
  await manager.waitForBackground('s1')
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    sessionManager: manager,
    pkg: { version: 'test', dependencies: {} },
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { manager, port: (await transport.start()).port }
}

async function post(port: number, method: string) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ session_id: 's1' }),
  })
  return { status: response.status, body: await response.json() }
}

describe('daemon Session local operations HTTP', () => {
  it('resolves the canonical local workdir without center session storage', async () => {
    const workdir = vi.fn(async () => '/tmp/session-workdir')
    const { manager } = await start(
      { status: () => 'idle', close: async () => undefined },
      { workdir },
    )

    await expect(manager.workdir('s1')).resolves.toBe('/tmp/session-workdir')
    expect(workdir).toHaveBeenCalledWith('s1', {
      session_id: 's1',
      task_id: 't1',
      agent_id: 'a1',
    })
  })

  it('returns OutcomeUnknown once while interrupt retains the lane and never retries it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const interrupt = vi.fn(async () => gate)
    const close = vi.fn(async () => undefined)
    const { port } = await start(
      { status: () => 'turn_running', interrupt, close },
      { deadlineMs: 10 },
    )

    await expect(post(port, 'daemon/session/interrupt')).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
    const closing = post(port, 'daemon/session/close')
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(close).not.toHaveBeenCalled()
    release()
    await expect(closing).resolves.toMatchObject({ status: 200, body: { status: 'stopped' } })
    expect(interrupt).toHaveBeenCalledTimes(1)
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('checks turn_running inside the lane instead of reporting a stale interrupt success', async () => {
    let status: 'idle' | 'turn_running' = 'turn_running'
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const contextUsage = vi.fn(async (): Promise<RuntimeContextUsageResult> => {
      await gate
      return { status: 'unavailable', reason: 'sdk_not_supported', message: 'none' }
    })
    const interrupt = vi.fn(async () => undefined)
    const { port } = await start(
      {
        status: () => status,
        close: async () => undefined,
        interrupt,
        getContextUsage: contextUsage,
      },
      { deadlineMs: 10 },
    )
    await expect(post(port, 'daemon/session/context-usage')).resolves.toMatchObject({ status: 504 })
    const request = post(port, 'daemon/session/interrupt')
    status = 'idle'
    release()
    await expect(request).resolves.toMatchObject({
      status: 409,
      body: { code: 'SessionUnavailable' },
    })
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('reuses the one close promise for concurrent close and abandon', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const close = vi.fn(async () => gate)
    const { port } = await start({ status: () => 'idle', close }, { deadlineMs: 100 })
    const first = post(port, 'daemon/session/close')
    const second = post(port, 'daemon/session/abandon')
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    release()
    await expect(first).resolves.toMatchObject({ status: 200, body: { status: 'stopped' } })
    await expect(second).resolves.toMatchObject({
      status: 200,
      body: { status: 'already_stopped' },
    })
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('distinguishes unsupported context usage from failures and timeout', async () => {
    const unsupported = await start({ status: () => 'idle', close: async () => undefined })
    await expect(post(unsupported.port, 'daemon/session/context-usage')).resolves.toMatchObject({
      status: 200,
      body: { status: 'unavailable', reason: 'sdk_not_supported' },
    })
    const failed = await start({
      status: () => 'idle',
      close: async () => undefined,
      getContextUsage: async () => {
        throw new Error('usage failed')
      },
    })
    await expect(post(failed.port, 'daemon/session/context-usage')).resolves.toMatchObject({
      status: 500,
      body: { code: 'InternalError' },
    })
    const timedOut = await start(
      {
        status: () => 'idle',
        close: async () => undefined,
        getContextUsage: async () => new Promise<never>(() => undefined),
      },
      { deadlineMs: 10 },
    )
    await expect(post(timedOut.port, 'daemon/session/context-usage')).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
  })

  it('keeps cleanup mutually exclusive with running and timed-out git status', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-local-git-cleanup-'))
    dirs.push(root)
    const store = join(root, 'store')
    const workdir = join(root, 'workdir')
    await writeFile(store, 'keep')
    let releaseGit!: () => void
    const gitGate = new Promise<void>((resolve) => {
      releaseGit = resolve
    })
    let gitCalls = 0
    const assets = async () => ({
      managedRoot: root,
      storePath: store,
      wrapperPath: join(root, 'wrapper'),
      workdirReferencePath: workdir,
      workdirDeletePath: workdir,
      eventCachePath: join(root, 'cache'),
      materializationPath: join(root, 'materialized'),
    })
    const { manager, port } = await start(
      { status: () => 'idle', close: async () => undefined },
      {
        deadlineMs: 10,
        gitStatus: async () => {
          gitCalls++
          await gitGate
          return { status: 'not_git' }
        },
        cleanupAssets: assets,
      },
    )
    manager.observeRuntimeTerminal('s1', 'ended')
    await expect(post(port, 'daemon/session/git-status')).resolves.toMatchObject({ status: 504 })
    await expect(post(port, 'daemon/session/cleanup')).resolves.toMatchObject({
      status: 409,
      body: { code: 'SessionUnavailable' },
    })
    expect(await stat(store)).toBeDefined()
    expect(gitCalls).toBe(1)
    releaseGit()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await expect(post(port, 'daemon/session/cleanup')).resolves.toMatchObject({ status: 200 })
  })

  it('rejects git status before its resolver while cleanup holds the reservation', async () => {
    const root = await mkdtemp(join(tmpdir(), 'session-local-cleanup-git-'))
    dirs.push(root)
    const store = join(root, 'store')
    await writeFile(store, 'keep')
    let releaseCleanup!: () => void
    let enterCleanup!: () => void
    const cleanupEntered = new Promise<void>((resolve) => {
      enterCleanup = resolve
    })
    const cleanupGate = new Promise<void>((resolve) => {
      releaseCleanup = resolve
    })
    const gitStatus = vi.fn(async () => ({ status: 'not_git' }))
    const { manager, port } = await start(
      { status: () => 'idle', close: async () => undefined },
      {
        gitStatus,
        cleanupAssets: async () => {
          enterCleanup()
          await cleanupGate
          return {
            managedRoot: root,
            storePath: store,
            wrapperPath: join(root, 'wrapper'),
            workdirReferencePath: join(root, 'workdir'),
            workdirDeletePath: join(root, 'workdir'),
            eventCachePath: join(root, 'cache'),
            materializationPath: join(root, 'materialized'),
          }
        },
      },
    )
    manager.observeRuntimeTerminal('s1', 'ended')
    const cleanup = post(port, 'daemon/session/cleanup')
    await cleanupEntered
    await expect(post(port, 'daemon/session/git-status')).resolves.toMatchObject({
      status: 409,
      body: { code: 'SessionUnavailable' },
    })
    expect(gitStatus).not.toHaveBeenCalled()
    releaseCleanup()
    await expect(cleanup).resolves.toMatchObject({ status: 200 })
  })

  it('keeps the unique close and lane after close deadline until the Runtime settles', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const close = vi.fn(async () => gate)
    const interrupt = vi.fn(async () => undefined)
    const { port } = await start(
      { status: () => 'turn_running', close, interrupt },
      { deadlineMs: 10 },
    )
    await expect(post(port, 'daemon/session/close')).resolves.toMatchObject({ status: 504 })
    const secondClose = post(port, 'daemon/session/abandon')
    const pendingInterrupt = post(port, 'daemon/session/interrupt')
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(close).toHaveBeenCalledTimes(1)
    expect(interrupt).not.toHaveBeenCalled()
    release()
    await expect(secondClose).resolves.toMatchObject({
      status: 200,
      body: { status: 'already_stopped' },
    })
    await expect(pendingInterrupt).resolves.toMatchObject({ status: 409 })
    expect(close).toHaveBeenCalledTimes(1)
    expect(interrupt).not.toHaveBeenCalled()
  })

  it('returns real git status and exposes read timeout as OutcomeUnknown', async () => {
    const ok = await start(
      { status: () => 'idle', close: async () => undefined },
      { gitStatus: async () => ({ status: 'not_git' }) },
    )
    await expect(post(ok.port, 'daemon/session/git-status')).resolves.toEqual({
      status: 200,
      body: { status: 'not_git' },
    })
    const timedOut = await start(
      { status: () => 'idle', close: async () => undefined },
      { deadlineMs: 10, gitStatus: async () => new Promise<never>(() => undefined) },
    )
    await expect(post(timedOut.port, 'daemon/session/git-status')).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
  })
})
