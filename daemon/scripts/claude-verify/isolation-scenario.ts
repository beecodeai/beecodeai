/**
 * Concurrent Claude Worker isolation scenario.
 *
 * Opens two real managed Claude Workers against two deterministic loopback
 * Anthropic providers, drives both through the MCP `session_probe` tool and an
 * active `Bash sleep`, then closes them concurrently. It asserts settings, MCP,
 * workdir and provider isolation between the two Sessions, separate cgroups, and
 * durable close cleanup. Nothing here reads product internals beyond the same
 * entry points the daemon uses.
 */
import { strict as assert } from 'node:assert'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ResourceGuard } from '../../src/resources/resource-guard'
import type { SessionMessage } from '../../src/session/message-store/types'
import type { SessionRegistry } from '../../src/session/registry'
import { waitFor } from '../shared/goose-verifier-process'
import { startWorkerCallbackServer } from '../shared/goose-worker-callback-server'
import {
  assertDurableClose,
  assertSessionIsIsolated,
  assertWorkerRootEnvironmentIsolated,
} from './evidence'
import {
  type ClaudeLoopbackProvider,
  MCP_SERVER_NAME,
  PROBE_SENTINEL,
  SLEEP_MARKER,
  SLEEP_SENTINEL,
  startClaudeLoopbackProvider,
} from './loopback-provider'

type CreateRuntimeWorkerSession =
  typeof import('../../src/runtime/worker/runtime-worker-factory').createRuntimeWorkerSession
type ClaudeWorker = Awaited<ReturnType<CreateRuntimeWorkerSession>>

interface IsolationModules {
  ResourceGuard: typeof import('../../src/resources/resource-guard').ResourceGuard
  createRuntimeWorkerSession: CreateRuntimeWorkerSession
  setRuntimeWorkerDaemonBaseUrl: typeof import('../../src/runtime/worker/runtime-worker-factory').setRuntimeWorkerDaemonBaseUrl
  runtimeWorkerRegistry: typeof import('../../src/runtime/worker/runtime-worker-registry').runtimeWorkerRegistry
  SessionMessageReader: typeof import('../../src/session/message-store/sqlite-store').SessionMessageReader
  SessionRegistry: typeof import('../../src/session/registry').SessionRegistry
  safeSessionId: typeof import('../../src/resources/utils').safeSessionId
}

type SessionLabel = 'A' | 'B'

interface ClaudeIsolationSession {
  label: SessionLabel
  sessionId: number
  taskId: number
  agentId: number
  marker: string
  workdir: string
  providerLabel: string
  cgroupPath: string
  messageStorePath: string
  worker: ClaudeWorker
  activeCloseBoundary: number
}

export async function runClaudeIsolationScenario(options: { cgroupRoot: string }): Promise<void> {
  const tempRoot = mkdtempSync(join(tmpdir(), 'claude-worker-isolation-'))
  process.env.BEECODEAI_DIR = join(tempRoot, 'beecodeai')

  const providers = {
    A: await startClaudeLoopbackProvider('A'),
    B: await startClaudeLoopbackProvider('B'),
  }
  const modules = await loadIsolationModules()
  const callback = await startWorkerCallbackServer(
    {
      attach: (body) =>
        modules.runtimeWorkerRegistry.attach(body.sessionId, body.pid!, body.workerInstanceId),
      bootstrap: (body) =>
        modules.runtimeWorkerRegistry.bootstrap(body.sessionId, body.port!, body.workerInstanceId),
      startupResult: (body) =>
        modules.runtimeWorkerRegistry.reportStartupResult(
          body.sessionId,
          body as Parameters<typeof modules.runtimeWorkerRegistry.reportStartupResult>[1],
          body.workerInstanceId,
        ),
      messageCommitted: (body) =>
        modules.runtimeWorkerRegistry.reportCommitted(
          body.sessionId,
          body.committedThrough!,
          body.workerInstanceId,
        ),
    },
    'claude-isolation',
  )
  modules.setRuntimeWorkerDaemonBaseUrl(`http://127.0.0.1:${callback.port}`)

  const guard = new modules.ResourceGuard(options.cgroupRoot)
  const registry = new modules.SessionRegistry({ idleTimeoutMs: 0 })
  const baseId = process.pid * 1000
  const sessions: ClaudeIsolationSession[] = []

  try {
    const sessionA = await openClaudeWorker({
      modules,
      guard,
      registry,
      provider: providers.A,
      callbackPort: callback.port,
      cgroupRoot: options.cgroupRoot,
      tempRoot,
      label: 'A',
      sessionId: baseId + 1,
      taskId: baseId + 1,
      agentId: 1,
    })
    sessions.push(sessionA)
    const sessionB = await openClaudeWorker({
      modules,
      guard,
      registry,
      provider: providers.B,
      callbackPort: callback.port,
      cgroupRoot: options.cgroupRoot,
      tempRoot,
      label: 'B',
      sessionId: baseId + 2,
      taskId: baseId + 2,
      agentId: 2,
    })
    sessions.push(sessionB)

    await Promise.all([
      sessionA.worker.handle.prompt({
        inputId: 'evt:verify-claude-isolation-a-probe',
        text: `Report the session probe. ${PROBE_SENTINEL}`,
      }),
      sessionB.worker.handle.prompt({
        inputId: 'evt:verify-claude-isolation-b-probe',
        text: `Report the session probe. ${PROBE_SENTINEL}`,
      }),
    ])
    await waitForProbeEvidence(modules, sessionA, sessionB)

    const storeA = readStore(modules, sessionA)
    const storeB = readStore(modules, sessionB)
    assertSessionIsIsolated({
      label: 'A',
      messages: storeA.messages,
      ownMarker: sessionA.marker,
      otherMarker: sessionB.marker,
      ownWorkdir: sessionA.workdir,
      otherWorkdir: sessionB.workdir,
      ownProviderLabel: sessionA.providerLabel,
      otherProviderLabel: sessionB.providerLabel,
    })
    assertSessionIsIsolated({
      label: 'B',
      messages: storeB.messages,
      ownMarker: sessionB.marker,
      otherMarker: sessionA.marker,
      ownWorkdir: sessionB.workdir,
      otherWorkdir: sessionA.workdir,
      ownProviderLabel: sessionB.providerLabel,
      otherProviderLabel: sessionA.providerLabel,
    })

    for (const session of sessions) {
      assert(
        existsSync(session.cgroupPath),
        `session ${session.label} cgroup missing: ${session.cgroupPath}`,
      )
      assertWorkerRootEnvironmentIsolated(session.cgroupPath)
    }
    assert.notEqual(sessionA.cgroupPath, sessionB.cgroupPath, 'sessions share a cgroup')

    sessionA.activeCloseBoundary = readStore(modules, sessionA).maxSeq
    sessionB.activeCloseBoundary = readStore(modules, sessionB).maxSeq

    await Promise.all([
      sessionA.worker.handle.prompt({
        inputId: 'evt:verify-claude-isolation-a-sleep',
        text: `Start the long running command. ${SLEEP_SENTINEL}`,
      }),
      sessionB.worker.handle.prompt({
        inputId: 'evt:verify-claude-isolation-b-sleep',
        text: `Start the long running command. ${SLEEP_SENTINEL}`,
      }),
    ])
    await Promise.all([waitForSleepProcess(sessionA), waitForSleepProcess(sessionB)])

    // 关会话前确认这一轮真的开始了（TurnStarted 落库）：prompt 被受理但 turn 尚未开始的
    // 窗口里关闭，产品不欠一个 aborted result，断言会误判。
    for (const session of sessions) {
      await waitFor(
        () =>
          readStore(modules, session).messages.some(
            (message) =>
              message.kind === 'raw' &&
              message.contentType === 'control_fact' &&
              (message.content as { type?: unknown } | null)?.type === 'TurnStarted' &&
              (message.content as { turnId?: unknown } | null)?.turnId === 2,
          ),
        15_000,
        'session ' + session.label + ' sleep turn started',
      )
    }
    await Promise.all([
      closeClaudeWorker(registry, sessionA),
      closeClaudeWorker(registry, sessionB),
    ])
    await waitFor(
      () => !existsSync(sessionA.cgroupPath) && !existsSync(sessionB.cgroupPath),
      15_000,
      'Claude session cgroup cleanup',
    )

    for (const session of sessions) {
      assert(
        !existsSync(`${session.messageStorePath}.writer-lease`),
        `session ${session.label} left a writer lease`,
      )
      const store = readStore(modules, session)
      assertDurableClose({
        label: session.label,
        messages: store.messages,
        maxSeq: store.maxSeq,
        activeCloseBoundary: session.activeCloseBoundary,
      })
    }

    for (const label of ['A', 'B'] as const) {
      const provider = providers[label]
      assert(
        provider.requestCount() >= 2,
        `provider ${label} only served ${provider.requestCount()} requests`,
      )
    }

    console.log(
      JSON.stringify(
        {
          ok: true,
          cgroupIsolationVerified: true,
          cgroupRoot: options.cgroupRoot,
          scenarios: [
            'provider-env-isolation',
            'settings-marker-isolation',
            'mcp-probe-isolation',
            'workdir-isolation',
            'separate-cgroups',
            'concurrent-active-close',
            'durable-close-cleanup',
            'cross-session-regression',
          ],
          sessions: sessions.map((session) => ({
            label: session.label,
            sessionId: session.sessionId,
            workdir: session.workdir,
            marker: session.marker,
            cgroup: session.cgroupPath,
            providerLabel: session.providerLabel,
            providerRequests: providers[session.label].requestCount(),
            activeCloseBoundary: session.activeCloseBoundary,
          })),
        },
        null,
        2,
      ),
    )
  } finally {
    for (const session of sessions) {
      await closeClaudeWorker(registry, session).catch(() => undefined)
    }
    await Promise.allSettled([providers.A.close(), providers.B.close()])
    await callback.close()
    rmSync(tempRoot, { recursive: true, force: true })
  }
}

async function loadIsolationModules(): Promise<IsolationModules> {
  const [resourceGuard, factory, workerRegistry, store, sessionRegistry, utils] = await Promise.all(
    [
      import('../../src/resources/resource-guard'),
      import('../../src/runtime/worker/runtime-worker-factory'),
      import('../../src/runtime/worker/runtime-worker-registry'),
      import('../../src/session/message-store/sqlite-store'),
      import('../../src/session/registry'),
      import('../../src/resources/utils'),
    ],
  )
  return {
    ResourceGuard: resourceGuard.ResourceGuard,
    createRuntimeWorkerSession: factory.createRuntimeWorkerSession,
    setRuntimeWorkerDaemonBaseUrl: factory.setRuntimeWorkerDaemonBaseUrl,
    runtimeWorkerRegistry: workerRegistry.runtimeWorkerRegistry,
    SessionMessageReader: store.SessionMessageReader,
    SessionRegistry: sessionRegistry.SessionRegistry,
    safeSessionId: utils.safeSessionId,
  }
}

function prepareWorkdir(
  tempRoot: string,
  label: SessionLabel,
): { workdir: string; marker: string } {
  const workdir = join(tempRoot, `workdir-${label}`)
  const marker = `CLAUDE-ISOLATION-${label}-${randomUUID()}`
  mkdirSync(join(workdir, '.claude'), { recursive: true })
  writeFileSync(
    join(workdir, '.claude', 'settings.json'),
    JSON.stringify({ env: { CLAUDE_SESSION_MARKER: marker } }),
  )
  writeFileSync(
    join(workdir, '.mcp.json'),
    JSON.stringify({
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: process.execPath,
          args: [join(import.meta.dirname, '..', 'fixtures', 'claude-mcp-server.mjs')],
        },
      },
    }),
  )
  return { workdir, marker }
}

async function openClaudeWorker(options: {
  modules: IsolationModules
  guard: ResourceGuard
  registry: SessionRegistry
  provider: ClaudeLoopbackProvider
  callbackPort: number
  cgroupRoot: string
  tempRoot: string
  label: SessionLabel
  sessionId: number
  taskId: number
  agentId: number
}): Promise<ClaudeIsolationSession> {
  const { modules } = options
  const { workdir, marker } = prepareWorkdir(options.tempRoot, options.label)
  const cgroupPath = join(options.cgroupRoot, 'sessions', modules.safeSessionId(options.sessionId))
  assert(!existsSync(cgroupPath), `refusing to reuse existing cgroup ${cgroupPath}`)
  options.registry.registerPlaceholder(options.sessionId, {
    taskId: options.taskId,
    agentId: options.agentId,
    runtimeType: 'claude',
  })
  options.registry.attachTurnQueue(options.sessionId)
  const scope = await options.guard.createScope(options.sessionId)
  assert.equal(
    options.guard.fallbackReason,
    'cgroup-ready',
    `cgroup unavailable: ${options.guard.fallbackReason}`,
  )
  const worker = await modules.createRuntimeWorkerSession({
    registry: options.registry,
    scope,
    serverUrl: `http://127.0.0.1:${options.callbackPort}`,
    computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    workdir,
    context: undefined,
    providerEnv: {
      ANTHROPIC_AUTH_TOKEN: `loopback-${options.label}`,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${options.provider.port}`,
      ANTHROPIC_MODEL: 'claude-sonnet-4-20250514',
      ANTHROPIC_DEFAULT_HAIKU_MODEL: 'claude-sonnet-4-20250514',
      ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-20250514',
      ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-sonnet-4-20250514',
    },
    runtimeSessionId: undefined,
    runtimeType: 'claude',
    onScopeCleanup: (id) => options.guard.unregisterScope(id),
  })
  options.registry.openWorkerSession({
    sessionId: options.sessionId,
    agentId: options.agentId,
    taskId: options.taskId,
    runtimeType: 'claude',
    runtimeSession: worker.handle,
    workerInstanceId: worker.workerInstanceId,
    messageStorePath: worker.messageStorePath,
  })
  await worker.activate()
  return {
    label: options.label,
    sessionId: options.sessionId,
    taskId: options.taskId,
    agentId: options.agentId,
    marker,
    workdir,
    providerLabel: `PROVIDER-${options.label}`,
    cgroupPath,
    messageStorePath: worker.messageStorePath,
    worker,
    activeCloseBoundary: 0,
  }
}

async function closeClaudeWorker(
  registry: SessionRegistry,
  session: ClaudeIsolationSession,
): Promise<void> {
  if (registry.get(session.sessionId)) {
    await registry.close(session.sessionId)
  }
}

function readStore(
  modules: IsolationModules,
  session: Pick<ClaudeIsolationSession, 'sessionId' | 'messageStorePath'>,
): { maxSeq: number; messages: SessionMessage[] } {
  const reader = new modules.SessionMessageReader(session.sessionId, session.messageStorePath)
  try {
    const maxSeq = reader.maxSeq()
    return { maxSeq, messages: reader.listAfter(0, maxSeq) }
  } finally {
    reader.close()
  }
}

async function waitForProbeEvidence(
  modules: IsolationModules,
  sessionA: ClaudeIsolationSession,
  sessionB: ClaudeIsolationSession,
): Promise<void> {
  await waitFor(
    () => {
      if (!existsSync(sessionA.messageStorePath) || !existsSync(sessionB.messageStorePath)) {
        return false
      }
      const serializedA = JSON.stringify(readStore(modules, sessionA).messages)
      const serializedB = JSON.stringify(readStore(modules, sessionB).messages)
      return (
        serializedA.includes(sessionA.marker) &&
        serializedA.includes(sessionA.workdir) &&
        serializedA.includes(sessionA.providerLabel) &&
        serializedB.includes(sessionB.marker) &&
        serializedB.includes(sessionB.workdir) &&
        serializedB.includes(sessionB.providerLabel)
      )
    },
    90_000,
    'concurrent Claude probe evidence',
  )
}

async function waitForSleepProcess(session: ClaudeIsolationSession): Promise<void> {
  await waitFor(
    () => {
      if (!existsSync(session.cgroupPath)) return false
      const pids = readFileSync(join(session.cgroupPath, 'cgroup.procs'), 'utf8')
        .trim()
        .split('\n')
        .filter(Boolean)
      return pids.some((pid) => {
        try {
          const command = readFileSync(`/proc/${pid}/cmdline`, 'utf8').replaceAll('\0', ' ')
          return command.includes(SLEEP_MARKER)
        } catch {
          return false
        }
      })
    },
    30_000,
    `session ${session.label} running the sleep loop`,
  )
}
