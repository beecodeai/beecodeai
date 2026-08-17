import { spawn } from 'node:child_process'
import { createServer, type Socket } from 'node:net'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import type { RequestFact } from '../../request-fact'
import { CommentRowSchema } from '../../schemas/wire-outbound/comments'
import { RuntimeInfoSchema } from '../../schemas/wire-outbound/daemon'
import { GitStatusResponseSchema } from '../../schemas/wire-outbound/sessions'
import { encodeSessionContext } from '../../session-context'

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const cliEntry = fileURLToPath(new URL('../../cli/index.js', import.meta.url))
const MAX_OUTPUT_BYTES = 1024 * 1024

interface Tripwire {
  url: string
  connections: number
  requests: number
  close(): Promise<void>
}

export interface DirectEndpointContext {
  serverUrl: string
  daemonUrl: string
  sessionId: number
  agentId: number
  taskId: number
}

export interface DirectEndpointEvidence {
  category: 'comment' | 'runtime' | 'git'
  expectedTarget: 'server' | 'daemon'
  canonicalPath: string
  businessConfirmed: true
  wrongEndpointConnections: 0
  wrongEndpointRequests: 0
  requestCount: 1
}

export const CommentCreateResultSchema = CommentRowSchema.strict()
const RuntimeInfoResultSchema = z.object({ items: z.array(RuntimeInfoSchema) }).strict()

async function startTripwire(): Promise<Tripwire> {
  let connections = 0
  let requests = 0
  const sockets = new Set<Socket>()
  const server = createServer((socket) => {
    connections++
    sockets.add(socket)
    socket.once('data', () => {
      requests++
      socket.destroy()
    })
    socket.once('close', () => sockets.delete(socket))
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Tripwire failed to bind')
  return {
    url: `http://127.0.0.1:${address.port}`,
    get connections() {
      return connections
    },
    get requests() {
      return requests
    },
    close: async () => {
      for (const socket of sockets) socket.destroy()
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      )
    },
  }
}

async function runCli(args: string[], context: DirectEndpointContext): Promise<unknown> {
  const encoded = encodeSessionContext(context)
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliEntry, '--json', ...args], {
      cwd: repositoryRoot,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        BEECODEAI_SESSION_CONTEXT: encoded,
      },
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let bytes = 0
    let settled = false
    const fail = (message: string) => {
      if (settled) return
      settled = true
      reject(new Error(message))
    }
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= MAX_OUTPUT_BYTES) stdout += chunk.toString()
      else child.kill('SIGKILL')
    })
    child.stderr.resume()
    child.once('error', () => fail('Compiled CLI failed to start'))
    child.once('exit', (code) => {
      if (settled) return
      if (code !== 0 || bytes > MAX_OUTPUT_BYTES) {
        fail('Compiled CLI endpoint check failed')
        return
      }
      try {
        settled = true
        resolve(JSON.parse(stdout))
      } catch {
        fail('Compiled CLI returned invalid JSON')
      }
    })
  })
}

async function checkEndpoint({
  category,
  target,
  path,
  args,
  context,
  schema,
  requestFacts,
}: {
  category: DirectEndpointEvidence['category']
  target: DirectEndpointEvidence['expectedTarget']
  path: string
  args: string[]
  context: DirectEndpointContext
  schema: z.ZodType
  requestFacts: RequestFact[]
}): Promise<DirectEndpointEvidence> {
  const tripwire = await startTripwire()
  const baseline = requestFacts.length
  try {
    const routedContext = {
      ...context,
      ...(target === 'server'
        ? { serverUrl: context.serverUrl, daemonUrl: tripwire.url }
        : { serverUrl: tripwire.url, daemonUrl: context.daemonUrl }),
    }
    schema.parse(await runCli(args, routedContext))
    const deadline = Date.now() + 1000
    let facts: RequestFact[] = []
    do {
      facts = requestFacts
        .slice(baseline)
        .filter(
          (fact) =>
            fact.endpointRole === target &&
            fact.method === 'POST' &&
            fact.path === path &&
            fact.status === 200,
        )
      if (facts.length === 1) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    } while (Date.now() < deadline)
    if (facts.length !== 1)
      throw new Error(`Compiled CLI ${category} request fact count is invalid`)
    if (tripwire.connections !== 0 || tripwire.requests !== 0) {
      throw new Error(`Compiled CLI ${category} reached the wrong endpoint`)
    }
    return {
      category,
      expectedTarget: target,
      canonicalPath: path,
      businessConfirmed: true,
      wrongEndpointConnections: 0,
      wrongEndpointRequests: 0,
      requestCount: 1,
    }
  } finally {
    await tripwire.close()
  }
}

export async function verifyCompiledCliDirectEndpoints({
  context,
  commentContent,
  requestFacts,
}: {
  context: DirectEndpointContext
  commentContent: string
  requestFacts: RequestFact[]
}): Promise<DirectEndpointEvidence[]> {
  const comment = await checkEndpoint({
    category: 'comment',
    target: 'server',
    path: '/api/comment/create',
    args: ['comment', 'create', '--task-id', String(context.taskId), '--content', commentContent],
    context,
    schema: CommentCreateResultSchema,
    requestFacts,
  })
  const runtime = await checkEndpoint({
    category: 'runtime',
    target: 'daemon',
    path: '/api/daemon/runtime/runtimeInfo',
    args: ['runtime', 'info'],
    context,
    schema: RuntimeInfoResultSchema,
    requestFacts,
  })
  const git = await checkEndpoint({
    category: 'git',
    target: 'daemon',
    path: '/api/daemon/session/gitStatus',
    args: ['session', 'git-status', '--id', String(context.sessionId)],
    context,
    schema: GitStatusResponseSchema,
    requestFacts,
  })
  return [comment, runtime, git]
}
