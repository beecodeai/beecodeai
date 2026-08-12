import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const workerCalls = vi.hoisted(() => vi.fn())
vi.mock('../../src/runtime/worker/runtime-worker-factory', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../src/runtime/worker/runtime-worker-factory')>()
  return {
    ...actual,
    createRuntimeWorkerSession: workerCalls,
  }
})

const dirs: string[] = []
const servers: ReturnType<typeof createServer>[] = []
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  )
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
  vi.unstubAllEnvs()
  vi.resetModules()
  workerCalls.mockReset()
})

async function waitFor(check: () => boolean | Promise<boolean>): Promise<void> {
  for (let attempt = 0; attempt < 7000; attempt++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error('condition timed out')
}

async function post(port: number, method: string, body: object) {
  const response = await fetch(`http://127.0.0.1:${port}/api/${method.replaceAll('.', '/')}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

describe('successful production Daemon Session composition', () => {
  it('materializes strict context, opens managed Runtime, and applies idle and terminal ACKs', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-session-success-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))

    let daemonPort = 0
    const observed: string[] = []
    let releaseFirstNotification!: () => void
    const firstNotificationGate = new Promise<void>((resolve) => {
      releaseFirstNotification = resolve
    })
    let releaseTerminalRace!: () => void
    const terminalRaceGate = new Promise<void>((resolve) => {
      releaseTerminalRace = resolve
    })
    let notifications = 0
    const endpointCalls: string[] = []
    const context = {
      session: { id: 's1', task_id: 't1', agent_id: 'a1', computer_id: 'c1' },
      agent: {
        id: 'a1',
        computer_id: 'c1',
        display_name: 'Agent',
        description: '',
        provider_id: 'p1',
        runtime_type: 'claude',
        builtin_model: '',
        message_delivery_script: null,
        order: null,
        created_at: 1,
        updated_at: 2,
      },
      task: {
        id: 't1',
        num: 1,
        repo_id: 'r1',
        title: 'Task',
        description: '',
        status: 'open',
        agent_ids: ['a1'],
        paused_agent_ids: [],
        executor_agent_id: 'a1',
        reviewer_agent_id: null,
        last_event_id: 0,
        related_ids: [],
        created_at: 1,
        updated_at: 2,
        closed_at: null,
        is_recurring: false,
        recurrence_rule: null,
        dtstart: null,
        last_triggered_at: null,
        recurring_agent_ids: [],
        next_run_at: null,
        workflow_stage: 'developing',
        privileged_mode: false,
        credential_ids: ['cred1'],
        referenced_repo_ids: [],
        auto_follow_up_enabled: false,
        auto_follow_up_last_activity_at: null,
      },
      repo: {
        id: 'r1',
        repo_type: 'local_path',
        computer_id: 'c1',
        git_url: null,
        branch: null,
        local_path: dir,
        description: null,
        subdirectory: null,
        allow_init_script: false,
        init_sh: null,
        workdir_cache_json: null,
        credential_ids: [],
        created_at: 1,
        updated_at: 2,
      },
      memories: [],
    }
    const fakeServer = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => (raw += chunk))
      request.on('end', async () => {
        endpointCalls.push(request.url ?? '')
        response.setHeader('content-type', 'application/json')
        if (request.url === '/api/daemon/computer/register')
          return response.end('{"ok":true,"computer_id":"c1"}')
        if (request.url === '/api/daemon/execution-context/get')
          return response.end(JSON.stringify(context))
        if (request.url === '/api/daemon/credential/materialize')
          return response.end(
            '{"credential_id":"cred1","env_text":"TOKEN=CREDENTIAL_CANARY","files":[]}',
          )
        if (request.url === '/api/daemon/provider/materialize')
          return response.end('{"provider_id":"p1","env":{"MODEL_TOKEN":"PROVIDER_CANARY"}}')
        if (request.url === '/api/daemon/session/status-changed') {
          const { session_id } = JSON.parse(raw) as { session_id: string }
          const notification = ++notifications
          if (notification === 1) await firstNotificationGate
          if (notification === 7) await terminalRaceGate
          const status = await post(daemonPort, 'daemon.session.status', {
            session_ids: [session_id],
          })
          const snapshot = (status.body as { sessions: Array<{ last_status: string }> }).sessions[0]
          observed.push(snapshot.last_status)
          if (notification === 2) return response.end('')
          if (notification === 3)
            return response.end(
              JSON.stringify({
                status: 'acknowledged',
                session_id: 'other',
                observed_status: snapshot.last_status,
              }),
            )
          if (notification === 4)
            return response.end(
              JSON.stringify({
                status: 'acknowledged',
                session_id,
                observed_status: 'preparing',
              }),
            )
          if (notification === 5) return response.end(JSON.stringify({ status: 'acknowledged' }))
          return response.end(
            JSON.stringify({
              status: 'acknowledged',
              session_id,
              observed_status: snapshot.last_status,
            }),
          )
        }
        response.statusCode = 404
        response.end('{"error":{"code":"NOT_FOUND","message":"not found"}}')
      })
    })
    servers.push(fakeServer)
    await new Promise<void>((resolve) => fakeServer.listen(0, '127.0.0.1', resolve))
    const address = fakeServer.address()
    if (!address || typeof address === 'string') throw new Error('missing fake Server address')

    let failWorker!: (error: Error) => void
    let workerRegistry!: { markTurnRunning(sessionId: string): void }
    workerCalls.mockImplementation(
      async (options: {
        registry: { failWorkerSession(sessionId: string, error: Error): void }
        sessionId: string
        providerEnv: object
        runtimeSessionId?: string
      }) => {
        expect(options.providerEnv).toEqual({ MODEL_TOKEN: 'PROVIDER_CANARY' })
        expect(options.runtimeSessionId).toBeUndefined()
        workerRegistry = options.registry as typeof workerRegistry
        failWorker = (error) => options.registry.failWorkerSession(options.sessionId, error)
        const storePath = join(dir, 'worker.sqlite')
        const { SessionMessageWriter } = await import(
          '../../src/session/message-store/sqlite-store'
        )
        new SessionMessageWriter(options.sessionId, storePath).close()
        return {
          handle: { runtimeSessionId: 'runtime-1', close: vi.fn(async () => undefined) },
          messageStorePath: storePath,
          activate: vi.fn(async () => undefined),
          abort: vi.fn(async () => undefined),
          warnings: [],
        }
      },
    )
    const configPath = join(dir, 'computer.json')
    const { writeComputerConfigAtomic } = await import('../../src/computer/config')
    await writeComputerConfigAtomic(configPath, {
      computer_id: 'c1',
      server_url: `http://127.0.0.1:${address.port}`,
      listen_port: 1,
    })
    const { Daemon } = await import('../../src/daemon')
    const daemon = new Daemon({
      host: '127.0.0.1',
      port: 0,
      computerConfigPath: configPath,
      onListenerReady: (port) => (daemonPort = port),
    })
    await daemon.start()
    try {
      expect(
        (
          await post(daemonPort, 'daemon.session.ensure', {
            session_id: 's1',
            task_id: 't1',
            agent_id: 'a1',
          })
        ).body,
      ).toEqual({ status: 'accepted', last_status: 'preparing' })
      await waitFor(() => workerCalls.mock.calls.length === 1)
      await waitFor(
        async () =>
          (
            (await post(daemonPort, 'daemon.session.status', { session_ids: ['s1'] })).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'idle',
      )
      releaseFirstNotification()
      await waitFor(() => observed.includes('idle') && notifications >= 6)
      expect(workerCalls).toHaveBeenCalledOnce()
      expect(notifications).toBeGreaterThanOrEqual(6)
      expect(endpointCalls).toEqual(
        expect.arrayContaining([
          '/api/daemon/execution-context/get',
          '/api/daemon/credential/materialize',
          '/api/daemon/provider/materialize',
        ]),
      )
      const credentialPath = join(dir, 'data', 'session-materializations', 's1', 'cred1', 'env')
      expect(existsSync(credentialPath)).toBe(true)
      expect(await readFile(credentialPath, 'utf8')).toBe('TOKEN=CREDENTIAL_CANARY')
      expect(
        (
          (await post(daemonPort, 'daemon.session.status', { session_ids: ['s1'] })).body as {
            sessions: object[]
          }
        ).sessions[0],
      ).toMatchObject({ runtime_present: true, last_status: 'idle' })
      workerRegistry.markTurnRunning('s1')
      await waitFor(() => notifications === 7)
      failWorker(new Error('WORKER_EXIT_CANARY'))
      await waitFor(
        async () =>
          (
            (await post(daemonPort, 'daemon.session.status', { session_ids: ['s1'] })).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'failed',
      )
      releaseTerminalRace()
      await waitFor(() => observed.includes('failed') && notifications >= 8)
      await waitFor(
        async () =>
          (
            (await post(daemonPort, 'daemon.session.status', { session_ids: ['s1'] })).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'not_running',
      )
    } finally {
      await daemon.stop()
    }
  }, 60_000)
})
