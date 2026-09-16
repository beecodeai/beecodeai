import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
const computerToken = '859458.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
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
    headers: {
      authorization: `Computer ${computerToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: await response.json() }
}

describe('successful production Daemon Session composition', () => {
  it('uses the fixed managed root for local_path and ignores subdirectory as cwd input', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-session-fixed-workdir-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const { taskWorkdir } = await import('../../src/services/task-paths')
    const managedRoot = taskWorkdir(1013, 603396)
    const prepareManagedRoot = vi.fn(async () => managedRoot)
    const prepareRepository = vi.fn(async () => [])
    const { prepareExecutionWorkdir } = await import(
      '../../src/session-manager/session-composition'
    )

    const local = await prepareExecutionWorkdir(
      {
        agent: { id: 603396 },
        task: { id: 1013 },
        repo: {
          repoType: 'local_path',
          localPath: 'C:\\work\\repo',
          subdirectory: null,
        },
      } as never,
      prepareManagedRoot,
      prepareRepository,
    )
    expect(local).toEqual({ path: managedRoot })
    expect(prepareRepository).not.toHaveBeenCalled()

    const git = await prepareExecutionWorkdir(
      {
        agent: { id: 603396 },
        task: { id: 1013 },
        repo: {
          id: 323794,
          repoType: 'git',
          gitUrl: 'https://example.test/repo.git',
          branch: 'main',
          subdirectory: 'missing/subdirectory',
          allowInitScript: false,
          workdirCacheJson: null,
        },
      } as never,
      prepareManagedRoot,
      prepareRepository,
    )
    expect(git).toEqual({ path: managedRoot })
    expect(prepareRepository).toHaveBeenCalledOnce()
  })

  it('keeps existing managed workdir content when the main repository configuration is invalid', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'daemon-session-workdir-fallback-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_ENV', 'test')
    vi.stubEnv('BEECODEAI_DIR', join(dir, 'data'))
    const { taskWorkdir } = await import('../../src/services/task-paths')
    const managedRoot = taskWorkdir(1013, 603396)
    await mkdir(managedRoot, { recursive: true })
    const existingFile = join(managedRoot, 'uncommitted.txt')
    await writeFile(existingFile, 'keep me')
    const { prepareExecutionWorkdir } = await import(
      '../../src/session-manager/session-composition'
    )

    const result = await prepareExecutionWorkdir(
      {
        agent: { id: 603396 },
        task: { id: 1013 },
        repo: {
          id: 323794,
          repoType: 'git',
          gitUrl: null,
          branch: null,
          allowInitScript: false,
          workdirCacheJson: null,
        },
      } as never,
      async () => managedRoot,
    )

    expect(result).toEqual({
      path: managedRoot,
      warning: '代码库配置无效，当前工作目录可能是已有旧内容或空白目录。',
    })
    expect(await readFile(existingFile, 'utf8')).toBe('keep me')
  })

  it('walks register, context/materialize, attachment catch-up, Runtime, Message HTTP/SSE, and terminal Task cleanup', async () => {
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
    let dynamicMentionReady = false
    const context = {
      session: { id: 335153, taskId: 1013, agentId: 603396, computerId: 859458 },
      agent: {
        id: 603396,
        computerId: 859458,
        memoryPoolId: 603396,
        name: 'Agent',
        description: '',
        providerId: 462068,
        runtimeType: 'claude',
        builtinModel: '',
        modelId: null,
        modelApi: null,
        reasoningEffort: null,
        order: null,
        createdAt: 1,
        updatedAt: 2,
      },
      task: {
        id: 1013,
        repoId: 323794,
        title: 'Task',
        description: '',
        status: 'open',
        agentIds: [603396],
        pausedAgentIds: [],
        executorAgentId: 603396,
        reviewerAgentId: null,
        lastEventId: 0,
        relatedIds: [],
        createdAt: 1,
        updatedAt: 2,
        closedAt: null,
        isRecurring: false,
        isPinned: false,
        recurrenceRule: null,
        dtstart: null,
        lastTriggeredAt: null,
        recurringAgentIds: [],
        nextRunAt: null,
        workflowStage: 'developing',
        privilegedMode: false,
        credentialIds: [514511],
        referencedRepoIds: [932288],
        autoFollowUpEnabled: false,
        autoFollowUpLastActivityAt: null,
      },
      repo: {
        id: 323794,
        name: 'Repo',
        repoType: 'local_path',
        computerId: 859458,
        gitUrl: null,
        branch: null,
        localPath: dir,
        description: null,
        subdirectory: null,
        allowInitScript: false,
        initSh: null,
        workdirCacheJson: null,
        credentialIds: [],
        createdAt: 1,
        updatedAt: 2,
      },
      referencedRepos: [
        {
          id: 932288,
          name: 'Referenced local repository',
          repoType: 'local_path' as const,
          computerId: 859458,
          gitUrl: null,
          branch: null,
          localPath: dir,
          description: 'Dynamic referenced repository',
          subdirectory: null,
          allowInitScript: false,
          initSh: null,
          workdirCacheJson: null,
          credentialIds: [] as number[],
          createdAt: 1,
          updatedAt: 2,
        },
      ],
      agentMemory: '',
      memories: [],
    }
    const fakeServer = createServer((request, response) => {
      let raw = ''
      request.on('data', (chunk) => (raw += chunk))
      request.on('end', async () => {
        const path = request.url ?? ''
        const body = raw ? (JSON.parse(raw) as unknown) : null
        requests.push({ method: request.method ?? '', path, body })
        if (request.url === '/api/attachment/20260813/walking.txt') {
          expect(request.method).toBe('GET')
          expect(request.url).toBe('/api/attachment/20260813/walking.txt')
          expect(raw).toBe('')
          response.setHeader('content-type', 'text/plain')
          response.setHeader('content-length', String(attachmentBytes.length))
          return response.end(attachmentBytes)
        }
        response.setHeader('content-type', 'application/json')
        if (request.url === '/api/daemon/computer/register')
          return response.end('{"ok":true,"computerId":859458}')
        if (request.url === '/api/daemon/executionContext/get')
          return response.end(JSON.stringify(context))
        if (request.url === '/api/daemon/session/binding/get')
          return response.end(
            JSON.stringify({
              sessionId: 335153,
              taskId: 1013,
              agentId: 603396,
              computerId: 859458,
            }),
          )
        if (request.url === '/api/daemon/credential/materialize')
          return response.end(
            JSON.stringify(
              (JSON.parse(raw) as { credentialId: number }).credentialId === 514511
                ? {
                    credentialId: 514511,
                    name: 'Fixture credential',
                    instructions: '',
                    envKeys: ['TOKEN'],
                    envText: 'TOKEN=CREDENTIAL_CANARY',
                    files: [],
                  }
                : (JSON.parse(raw) as { credentialId: number }).credentialId === 649512
                  ? {
                      credentialId: 649512,
                      name: 'Dynamic credential',
                      instructions: 'Use the materialized environment file.',
                      envKeys: ['DYNAMIC_TOKEN'],
                      envText: 'DYNAMIC_TOKEN=DYNAMIC_SECRET',
                      files: [],
                    }
                  : {
                      credentialId: 649513,
                      name: 'Referenced repository credential',
                      instructions: 'Use for the referenced repository.',
                      envKeys: ['REPO_TOKEN'],
                      envText: 'REPO_TOKEN=REPO_SECRET',
                      files: [],
                    },
            ),
          )
        if (request.url === '/api/daemon/provider/materialize')
          return response.end(
            JSON.stringify({
              providerId: 462068,
              apiKey: 'PROVIDER_CANARY',
              baseUrl: 'https://provider.example',
              modelId: 'fixture-model',
              modelApi: 'anthropic.messages',
              reasoningEffort: null,
            }),
          )
        if (request.url === '/api/daemon/session/taskEventsCatchUp') {
          const body = JSON.parse(raw) as { afterEventId: number }
          return response.end(
            JSON.stringify(
              body.afterEventId === 0
                ? {
                    agentIds: [603396],
                    items: [
                      {
                        id: 1,
                        taskId: 1013,
                        authorId: 4017,
                        authorType: 'human',
                        authorTaskId: null,
                        createdAt: 1,
                        type: 'comment',
                        content: '[walking](mention://attachment/20260813/walking.txt)',
                      },
                    ],
                    readThroughEventId: 1,
                    hasMore: false,
                  }
                : body.afterEventId === 1 && dynamicMentionReady
                  ? {
                      agentIds: [603396],
                      items: [
                        {
                          id: 2,
                          taskId: 1013,
                          authorId: null,
                          authorType: 'human',
                          authorTaskId: null,
                          createdAt: 2,
                          type: 'comment',
                          content:
                            '请继续处理 [credential](mention://credential/649512) [missing](mention://credential/649599) [repo](mention://repo/932288)',
                        },
                      ],
                      readThroughEventId: 2,
                      hasMore: false,
                    }
                  : {
                      agentIds: [603396],
                      items: [],
                      readThroughEventId: body.afterEventId,
                      hasMore: false,
                    },
            ),
          )
        }
        if (request.url === '/api/daemon/computer/heartbeat') {
          const report = JSON.parse(raw) as {
            reportSeq: number
            sessions: Array<{ lastStatus: string }>
          }
          notifications += 1
          observed.push(...report.sessions.map((session) => session.lastStatus))
          return response.end(
            JSON.stringify({
              status: 'acknowledged',
              reportSeq: report.reportSeq,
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
        registry: {
          failWorkerSession(sessionId: number, error: Error, workerInstanceId: string): void
        }
        sessionId: string
        providerEnv: object
        workdir: string
        runtimeSessionId?: string
      }) => {
        expect(options.providerEnv).toEqual({
          ANTHROPIC_AUTH_TOKEN: 'PROVIDER_CANARY',
          ANTHROPIC_BASE_URL: 'https://provider.example',
          ANTHROPIC_MODEL: 'fixture-model',
        })
        expect(options.runtimeSessionId).toBeUndefined()
        expect(options.workdir).toBe(join(dir, 'data', 'tasks', '1013', 'workdirs', '603396'))
        failWorker = (error) =>
          options.registry.failWorkerSession(options.sessionId, error, 'test-worker-instance')
        const { taskSessionsDir } = await import('../../src/services/task-paths')
        const storePath = join(taskSessionsDir(1013), `${options.sessionId}.sqlite`)
        await mkdir(taskSessionsDir(1013), { recursive: true })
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
            prompt: vi.fn(async ({ text, inputId }: { text: string; inputId?: string }) => {
              acceptedPrompts.push(text)
              if (inputId) {
                const consumed = new SessionMessageWriter(options.sessionId, storePath)
                const result = consumed.append(
                  {
                    runtimeType: 'claude',
                    kind: 'raw',
                    contentType: 'control_fact',
                    refSeq: null,
                    content: JSON.stringify({ type: 'InputConsumed', inputId }),
                  },
                  [],
                )
                consumed.close()
                options.registry.projectWorkerMessages(options.sessionId, result.committedThrough)
              }
              return { disposition: 'accepted' as const }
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
      computerId: 859458,
      serverUrl: `http://127.0.0.1:${address.port}`,
      computerToken,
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
      await waitFor(() =>
        requests.some((request) => request.path === '/api/daemon/computer/register'),
      )
      expect(
        (
          await post(daemonPort, 'daemon.session.ensure', {
            sessionId: 335153,
            taskId: 1013,
            agentId: 603396,
          })
        ).body,
      ).toEqual({ status: 'accepted', lastStatus: 'preparing' })
      await waitFor(() => workerCalls.mock.calls.length === 1)
      await waitFor(
        async () =>
          (
            (
              await post(daemonPort, 'daemon.session.status', {
                sessionIds: [335153],
              })
            ).body as {
              sessions: Array<{ lastStatus: string }>
            }
          ).sessions[0].lastStatus === 'idle',
      )
      await waitFor(() => observed.includes('idle'))
      expect(workerCalls).toHaveBeenCalledOnce()
      await waitFor(() => acceptedPrompts.length === 1)
      const materializedPath = join(
        dir,
        'data',
        'tasks',
        '1013',
        'uploads',
        '20260813',
        'walking.txt',
      )
      expect(acceptedPrompts[0]).toContain('<attachment-paths>')
      expect(acceptedPrompts[0]).toContain(materializedPath)
      expect(acceptedPrompts[0]).toContain('<boss-comment id="1" author="boss"')
      expect(acceptedPrompts[0]).not.toContain('未知 Agent（ID: 4017）')
      expect(await readFile(materializedPath)).toEqual(attachmentBytes)
      context.task.credentialIds.push(649512)
      context.referencedRepos[0].credentialIds.push(649513)
      dynamicMentionReady = true
      expect(
        await post(daemonPort, 'daemon.session.eventsAvailable', { sessionId: 335153 }),
      ).toEqual({ status: 200, body: { status: 'accepted' } })
      await waitFor(() => acceptedPrompts.length === 2)
      const dynamicPrompt = acceptedPrompts[1]
      expect(dynamicPrompt).toContain('<credential id="649512" name="Dynamic credential">')
      expect(dynamicPrompt).toContain(
        join(dir, 'data', 'session-materializations', '335153', '649512', 'env'),
      )
      expect(dynamicPrompt).toContain(`<referenced-repo id="932288">`)
      expect(dynamicPrompt).toContain(`<path>${dir}</path>`)
      expect(dynamicPrompt).toContain(
        '<credential id="649513" name="Referenced repository credential">',
      )
      expect(dynamicPrompt).toContain('请继续处理')
      expect(dynamicPrompt).toContain(
        '<credential id="649599">\n<error><![CDATA[不存在，可能已被移除]]></error>',
      )
      expect(dynamicPrompt).not.toContain('DYNAMIC_SECRET')
      expect(dynamicPrompt).not.toContain('REPO_SECRET')
      const checkpoint = (await import('../../src/db/session-checkpoints')).getSessionCheckpoint(
        (await import('../../src/db/database')).getDatabase(),
        335153,
      )
      expect(checkpoint).toEqual({
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
        lastConsumedEventId: 2,
      })
      const messages = await post(daemonPort, 'daemon.session.messages', {
        sessionId: 335153,
        afterSeq: 0,
        limit: 10,
      })
      expect(messages.status).toBe(200)
      const stream = await fetch(
        `http://127.0.0.1:${daemonPort}/api/daemon/session/messagesStream`,
        {
          method: 'POST',
          headers: {
            authorization: `Computer ${computerToken}`,
            'content-type': 'application/json',
            accept: 'text/event-stream',
          },
          body: JSON.stringify({ sessionId: 335153, afterSeq: 0 }),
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
          '/api/daemon/executionContext/get',
          '/api/daemon/session/binding/get',
          '/api/daemon/credential/materialize',
          '/api/daemon/provider/materialize',
        ]),
      )
      const credentialPath = join(
        dir,
        'data',
        'session-materializations',
        '335153',
        '514511',
        'env',
      )
      expect(existsSync(credentialPath)).toBe(true)
      expect(await readFile(credentialPath, 'utf8')).toBe('TOKEN=CREDENTIAL_CANARY')
      expect(
        (
          (
            await post(daemonPort, 'daemon.session.status', {
              sessionIds: [335153],
            })
          ).body as {
            sessions: object[]
          }
        ).sessions[0],
        // 该 mock 只提供 daemon 侧 handle：没有 worker 进程落 TurnStarted 事实，
        // 因此状态保持 idle（状态完全由 Runtime 的 turn 事实驱动，见任务 43414）。
      ).toMatchObject({ runtimePresent: true, lastStatus: 'idle' })
      failWorker(new Error('WORKER_EXIT_CANARY'))
      await waitFor(
        async () =>
          (
            (
              await post(daemonPort, 'daemon.session.status', {
                sessionIds: [335153],
              })
            ).body as {
              sessions: Array<{ lastStatus: string }>
            }
          ).sessions[0].lastStatus === 'failed',
      )
      await waitFor(() => observed.includes('failed'))
      await waitFor(
        async () =>
          (
            (
              await post(daemonPort, 'daemon.session.status', {
                sessionIds: [335153],
              })
            ).body as {
              sessions: Array<{ lastStatus: string }>
            }
          ).sessions[0].lastStatus === 'not_running',
      )
      const cleanup = await post(daemonPort, 'daemon.task.cleanup', { taskId: 1013 })
      expect(cleanup).toEqual({ status: 200, body: { status: 'cleaned' } })
      expect(existsSync(join(dir, 'data', 'tasks', '1013', 'uploads'))).toBe(false)
      expect(existsSync(join(dir, 'data', 'session-materializations', '335153'))).toBe(true)
      expect(existsSync(join(dir, 'data', 'tasks', 't1', 'sessions', 's1.sqlite'))).toBe(false)
      expect(
        (await import('../../src/db/session-checkpoints')).getSessionCheckpoint(
          (await import('../../src/db/database')).getDatabase(),
          335153,
        ),
      ).toEqual({
        sessionId: 335153,
        taskId: 1013,
        agentId: 603396,
        runtimeType: 'claude',
        runtimeSessionId: 'runtime-1',
        lastConsumedEventId: 2,
      })
      expect(new Set(requests.map((request) => request.method))).toEqual(new Set(['GET', 'POST']))
      expect(
        requests.filter((request) => request.path === '/api/daemon/computer/register'),
      ).toEqual([
        {
          method: 'POST',
          path: '/api/daemon/computer/register',
          body: {
            computerId: 859458,
            instanceId: expect.any(String),
            daemonUrl: `http://127.0.0.1:${daemonPort}`,
            platform: process.platform,
            arch: process.arch,
          },
        },
      ])
      expect(
        requests.find((request) => request.path === '/api/daemon/session/taskEventsCatchUp'),
      ).toEqual({
        method: 'POST',
        path: '/api/daemon/session/taskEventsCatchUp',
        body: { sessionId: 335153, afterEventId: 0, limit: 100 },
      })
      const allowedServerPaths = new Set([
        '/api/daemon/computer/register',
        '/api/daemon/executionContext/get',
        '/api/daemon/session/binding/get',
        '/api/daemon/credential/materialize',
        '/api/daemon/provider/materialize',
        '/api/daemon/session/taskEventsCatchUp',
        '/api/attachment/20260813/walking.txt',
        '/api/daemon/computer/heartbeat',
      ])
      expect(requests.filter((request) => !allowedServerPaths.has(request.path))).toEqual([])
    } finally {
      await daemon.stop()
    }
  }, 60_000)
})
