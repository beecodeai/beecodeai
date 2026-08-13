import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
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
  it('walks register, context/materialize, attachment catch-up, Runtime, Message HTTP/SSE, and terminal cleanup', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-session-success-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DB_PATH', join(dir, 'daemon.db'))
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))

    let daemonPort = 0
    const observed: string[] = []
    let notifications = 0
    const requests: Array<{ method: string; path: string; body: unknown }> = []
    const acceptedPrompts: string[] = []
    const attachmentBytes = Buffer.from('ATTACHMENT_CANARY')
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
        const path = request.url ?? ''
        const body = raw ? (JSON.parse(raw) as unknown) : null
        requests.push({ method: request.method ?? '', path, body })
        if (request.url === '/api/daemon/attachment/download') {
          expect(JSON.parse(raw)).toEqual({
            session_id: 's1',
            attachment_ref: 'attachment://20260813/walking.txt',
          })
          response.setHeader('content-type', 'application/octet-stream')
          response.setHeader('content-length', String(attachmentBytes.length))
          response.setHeader('x-attachment-filename', 'walking.txt')
          response.setHeader('x-attachment-media-type', 'text/plain')
          return response.end(attachmentBytes)
        }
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
        if (request.url === '/api/daemon/session/task-events-catch-up') {
          const body = JSON.parse(raw) as { after_event_id: number }
          return response.end(
            JSON.stringify(
              body.after_event_id === 0
                ? {
                    events: [
                      {
                        id: 1,
                        task_id: 't1',
                        author_id: 'boss',
                        author_type: 'human',
                        author_task_id: null,
                        created_at: 1,
                        type: 'comment',
                        content: '[walking](attachment://20260813/walking.txt)',
                      },
                    ],
                    read_through_event_id: 1,
                    has_more: false,
                  }
                : {
                    events: [],
                    read_through_event_id: body.after_event_id,
                    has_more: false,
                  },
            ),
          )
        }
        if (request.url === '/api/daemon/session/status-changed') {
          const { session_id } = JSON.parse(raw) as { session_id: string }
          notifications += 1
          const status = await post(daemonPort, 'daemon.session.status', {
            session_ids: [session_id],
          })
          const snapshot = (status.body as { sessions: Array<{ last_status: string }> }).sessions[0]
          observed.push(snapshot.last_status)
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
    workerCalls.mockImplementation(
      async (options: {
        registry: { failWorkerSession(sessionId: string, error: Error): void }
        sessionId: string
        providerEnv: object
        runtimeSessionId?: string
      }) => {
        expect(options.providerEnv).toEqual({ MODEL_TOKEN: 'PROVIDER_CANARY' })
        expect(options.runtimeSessionId).toBeUndefined()
        failWorker = (error) => options.registry.failWorkerSession(options.sessionId, error)
        const { taskSessionsDir } = await import('../../src/services/task-paths')
        const storePath = join(taskSessionsDir('t1'), `${options.sessionId}.sqlite`)
        await mkdir(taskSessionsDir('t1'), { recursive: true })
        const { SessionMessageWriter } = await import(
          '../../src/session/message-store/sqlite-store'
        )
        const writer = new SessionMessageWriter(options.sessionId, storePath)
        writer.append(
          {
            runtimeType: 'claude',
            kind: 'raw',
            contentType: 'user_prompt',
            refSeq: null,
            content: JSON.stringify({
              role: 'user',
              content: 'walking-message',
            }),
          },
          [
            {
              runtimeType: 'claude',
              kind: 'normalized',
              contentType: 'user_prompt',
              refSeq: null,
              content: JSON.stringify({ text: 'walking-message' }),
            },
          ],
        )
        writer.close()
        return {
          handle: {
            runtimeSessionId: 'runtime-1',
            prompt: vi.fn(async ({ text }: { text: string }) => {
              acceptedPrompts.push(text)
              return { disposition: 'started-turn' as const }
            }),
            interrupt: vi.fn(async () => undefined),
            close: vi.fn(async () => undefined),
          },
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
    await writeComputerConfigAtomic(configPath, {
      computer_id: 'c1',
      server_url: `http://127.0.0.1:${address.port}`,
      listen_port: daemonPort,
    })
    try {
      await waitFor(() =>
        requests.some((request) => request.path === '/api/daemon/computer/register'),
      )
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
            (
              await post(daemonPort, 'daemon.session.status', {
                session_ids: ['s1'],
              })
            ).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'idle',
      )
      await waitFor(() => observed.includes('idle'))
      expect(workerCalls).toHaveBeenCalledOnce()
      await waitFor(() => acceptedPrompts.length === 1)
      expect(acceptedPrompts[0]).toContain(
        join(dir, 'data', 'session-event-cache', 's1', 'uploads', '20260813', 'walking.txt'),
      )
      const checkpoint = (await import('../../src/db/session-checkpoints')).getSessionCheckpoint(
        (await import('../../src/db/database')).getDatabase(),
        's1',
      )
      expect(checkpoint).toEqual({
        session_id: 's1',
        runtime_session_id: 'runtime-1',
        last_consumed_event_id: 1,
      })
      const messages = await post(daemonPort, 'daemon.session.messages', {
        session_id: 's1',
        after_seq: 0,
        limit: 10,
      })
      expect(messages.status).toBe(200)
      const stream = await fetch(
        `http://127.0.0.1:${daemonPort}/api/daemon/session/messages-stream`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify({ session_id: 's1', after_seq: 0 }),
          signal: AbortSignal.timeout(2_000),
        },
      )
      expect(stream.status).toBe(200)
      const reader = stream.body!.getReader()
      const frame = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SSE replay timed out')), 2_000),
        ),
      ])
      expect(frame.done).toBe(false)
      expect(new TextDecoder().decode(frame.value)).toContain('walking-message')
      await reader.cancel().catch(() => undefined)
      expect(notifications).toBeGreaterThanOrEqual(2)
      expect(requests.map((request) => request.path)).toEqual(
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
          (
            await post(daemonPort, 'daemon.session.status', {
              session_ids: ['s1'],
            })
          ).body as {
            sessions: object[]
          }
        ).sessions[0],
      ).toMatchObject({ runtime_present: true, last_status: 'turn_running' })
      failWorker(new Error('WORKER_EXIT_CANARY'))
      await waitFor(
        async () =>
          (
            (
              await post(daemonPort, 'daemon.session.status', {
                session_ids: ['s1'],
              })
            ).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'failed',
      )
      await waitFor(() => observed.includes('failed'))
      await waitFor(
        async () =>
          (
            (
              await post(daemonPort, 'daemon.session.status', {
                session_ids: ['s1'],
              })
            ).body as {
              sessions: Array<{ last_status: string }>
            }
          ).sessions[0].last_status === 'not_running',
      )
      const cleanup = await post(daemonPort, 'daemon.session.cleanup', { session_id: 's1' })
      expect(cleanup).toEqual({ status: 200, body: { status: 'cleaned' } })
      expect(existsSync(join(dir, 'data', 'session-event-cache', 's1'))).toBe(false)
      expect(existsSync(join(dir, 'data', 'session-materializations', 's1'))).toBe(false)
      expect(existsSync(join(dir, 'data', 'tasks', 't1', 'sessions', 's1.sqlite'))).toBe(false)
      expect(
        (await import('../../src/db/session-checkpoints')).getSessionCheckpoint(
          (await import('../../src/db/database')).getDatabase(),
          's1',
        ),
      ).toEqual({
        session_id: 's1',
        runtime_session_id: 'runtime-1',
        last_consumed_event_id: 1,
      })
      expect(new Set(requests.map((request) => request.method))).toEqual(new Set(['POST']))
      expect(
        requests.filter((request) => request.path === '/api/daemon/computer/register'),
      ).toEqual([
        {
          method: 'POST',
          path: '/api/daemon/computer/register',
          body: { computer_id: 'c1', listen_port: daemonPort },
        },
      ])
      expect(
        requests.find((request) => request.path === '/api/daemon/session/task-events-catch-up'),
      ).toEqual({
        method: 'POST',
        path: '/api/daemon/session/task-events-catch-up',
        body: { session_id: 's1', after_event_id: 0, limit: 100 },
      })
      const allowedServerPaths = new Set([
        '/api/daemon/computer/register',
        '/api/daemon/execution-context/get',
        '/api/daemon/credential/materialize',
        '/api/daemon/provider/materialize',
        '/api/daemon/session/task-events-catch-up',
        '/api/daemon/attachment/download',
        '/api/daemon/session/status-changed',
      ])
      expect(requests.filter((request) => !allowedServerPaths.has(request.path))).toEqual([])
    } finally {
      await daemon.stop()
    }
  }, 60_000)
})
