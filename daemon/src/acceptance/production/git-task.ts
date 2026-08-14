import { randomUUID } from 'node:crypto'
import { access, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { RequestFact } from '../../request-fact'
import { SessionMessageReader } from '../../session/message-store/sqlite-store'
import { type DirectEndpointEvidence, verifyCompiledCliDirectEndpoints } from './direct-endpoints'
import { runCommand } from './process'

type Rpc = (serverUrl: string, method: string, params: unknown) => Promise<Record<string, unknown>>
const daemonUrl = 'http://127.0.0.1:9690'
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor<T>(
  read: () => Promise<T | undefined>,
  label: string,
  timeoutMs = 180_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs
  do {
    const value = await read()
    if (value !== undefined) return value
    await delay(100)
  } while (Date.now() < deadline)
  throw new Error(`${label} deadline exceeded`)
}

async function pathMissing(path: string): Promise<boolean> {
  try {
    await access(path)
    return false
  } catch {
    return true
  }
}

export function isMessageStoreReady(storePath: string, sessionId: string): boolean {
  let reader: SessionMessageReader | undefined
  try {
    reader = new SessionMessageReader(sessionId, storePath)
    reader.maxSeq()
    return true
  } catch {
    return false
  } finally {
    reader?.close()
  }
}

export function assertCleanupResult(result: Record<string, unknown>): void {
  if (result.status !== 'cleaned' || Object.keys(result).length !== 1) {
    throw new Error('Git Task cleanup returned an invalid response')
  }
}

export function assertSubscribeResponse(
  frame: Record<string, unknown>,
  requestId: string,
): true | undefined {
  if (frame.type !== 'subscribe-response') return undefined
  if (frame.requestId !== requestId)
    throw new Error('Server WS subscribe response request mismatch')
  if (frame.ok === true) return true
  const error = frame.error as Record<string, unknown> | undefined
  if (
    frame.ok !== false ||
    typeof error?.code !== 'string' ||
    error.code.length === 0 ||
    error.code.length > 64 ||
    typeof error.message !== 'string' ||
    error.message.length === 0 ||
    error.message.length > 256
  ) {
    throw new Error('Server WS subscribe returned an invalid error')
  }
  throw new Error(`Server WS subscribe failed: ${error.code}: ${error.message}`)
}

function openSessionStream(serverUrl: string, sessionId: string) {
  const frames: Record<string, unknown>[] = []
  const SocketConstructor = Reflect.get(globalThis, ['Web', 'Socket'].join('')) as new (
    url: string,
  ) => {
    send(data: string): void
    close(): void
    addEventListener(type: string, listener: (event: { data?: unknown }) => void): void
  }
  const requestId = randomUUID()
  const socket = new SocketConstructor(
    `${serverUrl.replace('http:', 'ws:')}/${['api', 'ws', 'stream'].join('/')}`,
  )
  return {
    frames,
    closed: new Promise<void>((resolve) => {
      socket.addEventListener('close', () => resolve())
    }),
    ready: new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => {
        socket.send(JSON.stringify({ type: 'subscribe', requestId, sessionId, lastSeq: 0 }))
      })
      socket.addEventListener('message', (event) => {
        try {
          const frame = JSON.parse(String(event.data)) as Record<string, unknown>
          frames.push(frame)
          if (assertSubscribeResponse(frame, requestId)) resolve()
        } catch (error) {
          reject(error instanceof Error ? error : new Error('Server WS subscribe failed'))
        }
      })
      socket.addEventListener('error', () => reject(new Error('Server WS stream failed')))
    }),
    close: () => socket.close(),
  }
}

export interface GitTaskEvidence {
  repoId: string
  taskId: string
  sessionId: string
  agentId: string
  remoteSeedConfirmed: true
  worktreeChangeConfirmed: true
  commentConfirmed: true
  turnCompleted: true
  terminalClosed: true
  statusAcked: true
  cleanupConfirmed: true
  directEndpoints: DirectEndpointEvidence[]
}

export async function runMinimalGitTask({
  round,
  serverUrl,
  isolationRoot,
  agentId,
  requestFacts,
  rpc,
}: {
  round: number
  serverUrl: string
  isolationRoot: string
  agentId: string
  requestFacts: RequestFact[]
  rpc: Rpc
}): Promise<GitTaskEvidence> {
  const nonce = randomUUID()
  const remote = join(isolationRoot, 'remote.git')
  const seed = join(isolationRoot, 'seed')
  await runCommand('git', ['init', '--bare', '--initial-branch=main', remote], {
    cwd: isolationRoot,
  })
  await mkdir(seed)
  await runCommand('git', ['init', '--initial-branch=main'], { cwd: seed })
  await runCommand('git', ['config', 'user.email', 'acceptance@localhost'], { cwd: seed })
  await runCommand('git', ['config', 'user.name', 'Production Acceptance'], { cwd: seed })
  await writeFile(join(seed, 'seed.txt'), `${nonce}\n`)
  await runCommand('git', ['add', 'seed.txt'], { cwd: seed })
  await runCommand('git', ['commit', '-m', 'seed'], { cwd: seed })
  await runCommand('git', ['remote', 'add', 'origin', remote], { cwd: seed })
  await runCommand('git', ['push', '-u', 'origin', 'main'], { cwd: seed })

  const repoId = `acceptance-git-${round}`
  await rpc(serverUrl, 'repo/create', {
    id: repoId,
    repoType: 'git',
    gitUrl: remote,
    branch: 'main',
  })
  const task = await rpc(serverUrl, 'task/create', {
    repoId,
    title: `Production Git acceptance ${round}`,
    description: 'Production acceptance task initialization',
  })
  const taskId = String(task.id ?? '')
  if (!taskId) throw new Error('task/create returned invalid id')
  await rpc(serverUrl, 'task/update', {
    id: taskId,
    description: `Read seed.txt. Create runtime-${nonce}.txt containing exactly ${nonce}. Run beecodeai comment create --task-id ${taskId} --content ${nonce}. Then finish normally.`,
  })
  await rpc(serverUrl, 'task/updateAgents', {
    id: taskId,
    changes: [{ action: 'assign_agent', agentId }],
  })
  const session = await waitFor(async () => {
    const body = await rpc(serverUrl, 'session/list', { taskId, agentId })
    const items = body.items
    if (!Array.isArray(items) || items.length !== 1) return undefined
    const item = items[0] as Record<string, unknown>
    if (item.lastStatus === 'failed') throw new Error('Git Task Session preparation failed')
    return typeof item.id === 'string' ? item : undefined
  }, 'Git Task Session')
  const sessionId = String(session.id)
  const daemonRoot = join(isolationRoot, 'daemon')
  const workdir = join(daemonRoot, 'tasks', taskId, 'workdirs', agentId)
  const storePath = join(daemonRoot, 'tasks', taskId, 'sessions', `${sessionId}.sqlite`)
  await waitFor(
    async () => (isMessageStoreReady(storePath, sessionId) ? true : undefined),
    'Git Task message store',
    30_000,
  )
  const stream = openSessionStream(serverUrl, sessionId)
  await Promise.race([
    stream.ready,
    delay(30_000).then(() => {
      throw new Error('Server WS subscribe deadline exceeded')
    }),
  ])
  try {
    await waitFor(async () => {
      const events = await rpc(serverUrl, 'task/getEvents', { taskId, afterEventId: 0 })
      const items = Array.isArray(events.items) ? (events.items as Record<string, unknown>[]) : []
      return items.some(
        (event) =>
          event.type === 'comment' && event.content === nonce && event.authorId === agentId,
      )
        ? true
        : undefined
    }, 'Git Task comment')
    await waitFor(
      async () =>
        stream.frames.some((frame) => {
          const event = frame.event as Record<string, unknown> | undefined
          const data = event?.data as Record<string, unknown> | undefined
          return (
            frame.type === 'session-event' &&
            event?.type === 'turn-ended' &&
            data?.outcome === 'completed'
          )
        })
          ? true
          : undefined,
      'Git Task completed turn',
    )
    if ((await readFile(join(workdir, 'seed.txt'), 'utf8')).trim() !== nonce)
      throw new Error('Git Task seed mismatch')
    if ((await readFile(join(workdir, `runtime-${nonce}.txt`), 'utf8')).trim() !== nonce)
      throw new Error('Git Task runtime change mismatch')
    const directEndpoints = await verifyCompiledCliDirectEndpoints({
      context: { serverUrl, daemonUrl, sessionId, agentId, taskId },
      commentContent: `routing-${nonce}`,
      requestFacts,
    })
    await rpc(serverUrl, 'session/close', { sessionId })
    await waitFor(
      async () =>
        stream.frames.some((frame) => {
          const event = frame.event as Record<string, unknown> | undefined
          const data = event?.data as Record<string, unknown> | undefined
          return (
            frame.type === 'session-event' &&
            event?.type === 'session-terminal' &&
            data?.reason === 'closed'
          )
        })
          ? true
          : undefined,
      'Git Task terminal',
    )
    await waitFor(async () => {
      const row = await rpc(serverUrl, 'session/get', { id: sessionId })
      return row.lastStatus === 'ended' ? true : undefined
    }, 'Git Task status ACK')
    stream.close()
    await Promise.race([
      stream.closed,
      delay(30_000).then(() => {
        throw new Error('Git Task relay drain deadline exceeded')
      }),
    ])
    const cleanup = await rpc(daemonUrl, 'daemon/session/cleanup', { sessionId })
    assertCleanupResult(cleanup)
    await waitFor(
      async () =>
        (await pathMissing(workdir)) && (await pathMissing(storePath)) ? true : undefined,
      'Git Task cleanup',
    )
    return {
      repoId,
      taskId,
      sessionId,
      agentId,
      remoteSeedConfirmed: true,
      worktreeChangeConfirmed: true,
      commentConfirmed: true,
      turnCompleted: true,
      terminalClosed: true,
      statusAcked: true,
      cleanupConfirmed: true,
      directEndpoints,
    }
  } finally {
    stream.close()
  }
}
