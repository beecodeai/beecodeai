import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildApp } from '../../src/app-builder'
import { createRouter } from '../../src/router-setup'
import type { RuntimeContextUsageResult } from '../../src/runtime/interface'
import { SessionRegistry } from '../../src/session/registry'
import { SessionManager } from '../../src/session-manager/session-manager'
import type { PreparedRuntime } from '../../src/session-manager/session-manager-contract'
import { DaemonTransport } from '../../src/transport/daemon-transport'

const transports: DaemonTransport[] = []
const computerToken = '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
afterEach(async () => {
  await Promise.all(transports.splice(0).map((transport) => transport.stop()))
})

async function start(
  runtime: PreparedRuntime,
  options: {
    deadlineMs?: number
    gitStatus?: () => Promise<unknown>
    workdir?: (
      sessionId: string,
      relationship?: { sessionId: string; taskId: number; agentId: string },
    ) => Promise<string>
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
  })
  await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
  await manager.waitForBackground(335153)
  const app = buildApp({
    registry,
    router: createRouter({ sessionManager: manager }),
    instanceId: 'instance-test',
    sessionManager: manager,
    getComputerConfig: () => ({
      computerId: 1,
      serverUrl: 'https://server.example.test',
      computerToken,
    }),
  })
  const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
  transports.push(transport)
  return { manager, port: (await transport.start()).port }
}

async function post(port: number, method: string) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${method}`, {
    method: 'POST',
    headers: { authorization: `Computer ${computerToken}`, 'content-type': 'application/json' },
    body: JSON.stringify({ sessionId: 335153 }),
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

    await expect(manager.workdir(335153)).resolves.toBe('/tmp/session-workdir')
    expect(workdir).toHaveBeenCalledWith(335153, {
      sessionId: 335153,
      taskId: 1013,
      agentId: 603396,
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

  it('interrupts a session while background work is still running', async () => {
    const interrupt = vi.fn(async () => undefined)
    const { port } = await start(
      { status: () => 'background_running', interrupt, close: async () => undefined },
      { deadlineMs: 100 },
    )

    await expect(post(port, 'daemon/session/interrupt')).resolves.toMatchObject({
      status: 200,
      body: { interrupted: true },
    })
    expect(interrupt).toHaveBeenCalledTimes(1)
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
    await expect(post(port, 'daemon/session/contextUsage')).resolves.toMatchObject({ status: 504 })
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
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1))
    const second = post(port, 'daemon/session/abandon')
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
    await expect(post(unsupported.port, 'daemon/session/contextUsage')).resolves.toMatchObject({
      status: 200,
      body: { status: 'unavailable', reason: 'sdk_not_supported' },
    })
    await expect(post(unsupported.port, 'daemon/session/runtimeInfo')).resolves.toMatchObject({
      status: 200,
      body: {
        context: { status: 'unavailable', reason: 'sdk_not_supported' },
        model: { status: 'unavailable', reason: 'sdk_not_supported' },
        reasoningEffort: { status: 'unavailable', reason: 'sdk_not_supported' },
      },
    })
    const failed = await start({
      status: () => 'idle',
      close: async () => undefined,
      getContextUsage: async () => {
        throw new Error('usage failed')
      },
    })
    await expect(post(failed.port, 'daemon/session/contextUsage')).resolves.toMatchObject({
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
    await expect(post(timedOut.port, 'daemon/session/contextUsage')).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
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
    await expect(post(ok.port, 'daemon/session/gitStatus')).resolves.toEqual({
      status: 200,
      body: { status: 'not_git' },
    })
    const timedOut = await start(
      { status: () => 'idle', close: async () => undefined },
      { deadlineMs: 10, gitStatus: async () => new Promise<never>(() => undefined) },
    )
    await expect(post(timedOut.port, 'daemon/session/gitStatus')).resolves.toMatchObject({
      status: 504,
      body: { code: 'OutcomeUnknown' },
    })
  })

  it('requestReset 只登记标记：返回 scheduled，会话状态不变', async () => {
    const registry = new SessionRegistry({ idleTimeoutMs: 0 })
    // 生产里 entry 由会话物化时注册；这里先占位，才能观察到标记落点。
    registry.registerPlaceholder(335153, {
      taskId: 1013,
      agentId: 603396,
      runtimeType: 'deepseekharness',
    })
    const manager = new SessionManager({
      prepare: async () => ({ status: () => 'idle', close: async () => undefined }),
      requestReset: (sessionId) => registry.requestReset(sessionId),
      operationDeadlineMs: 50,
    })
    await manager.ensure({ sessionId: 335153, taskId: 1013, agentId: 603396 })
    await manager.waitForBackground(335153)
    const app = buildApp({
      registry,
      router: createRouter({ sessionManager: manager }),
      instanceId: 'instance-test',
      sessionManager: manager,
      getComputerConfig: () => ({
        computerId: 1,
        serverUrl: 'https://server.example.test',
        computerToken,
      }),
    })
    const transport = new DaemonTransport({ host: '127.0.0.1', port: 0, app, registry })
    transports.push(transport)
    const port = (await transport.start()).port

    await expect(post(port, 'daemon/session/requestReset')).resolves.toEqual({
      status: 200,
      body: { scheduled: true },
    })
    expect(registry.isResetRequested(335153)).toBe(true)
    // 只是标记：会话仍在跑，没有被停掉。
    expect(manager.status([335153]).sessions[0]).toMatchObject({ runtimePresent: true })
  })
})
