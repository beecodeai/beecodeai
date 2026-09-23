/**
 * 控制面闸门 fixture：真实隧道客户端 + 真实 daemon app + 进程内 LocalModelGateway。
 * 通过 gzip 大 SSE 长流给网关持续施压，测试经真实隧道测控制面 RPC 延迟。
 * 仅用于 opt-in 验收，不进默认门禁。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGzip } from 'node:zlib'
import { LocalModelGateway } from '../../../../daemon/src/local-model-gateway/gateway'
import { PerformanceStore } from '../../../../daemon/src/model-performance/store'
import { DaemonTunnelClient } from '../../../../daemon/src/transport/daemon-tunnel-client'
import { buildSeamApp } from './app'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`missing env ${name}`)
  return value
}
function log(line: string): void {
  process.stdout.write(`${line}\n`)
}

const serverUrl = required('SEAM_SERVER_URL')
const computerId = Number(required('SEAM_COMPUTER_ID'))
const instanceId = required('SEAM_INSTANCE_ID')
const computerToken = required('SEAM_COMPUTER_TOKEN')
const loadMs = Number(process.env.SEAM_GATEWAY_LOAD_MS ?? '120000')

const seam = buildSeamApp({ computerId, instanceId, computerToken })
const dir = mkdtempSync(join(tmpdir(), 'gateway-gate-'))
const store = new PerformanceStore({ dbPath: join(dir, 'p.db') })
const gateway = new LocalModelGateway({ store })
await gateway.start()

const upstream = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch() {
    const deadline = Date.now() + loadMs + 10_000
    const gzip = createGzip()
    let closed = false
    const safeClose = () => {
      closed = true
    }
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        gzip.on('data', (chunk: Buffer) => {
          if (closed) return
          try {
            controller.enqueue(new Uint8Array(chunk))
          } catch {
            safeClose()
          }
        })
        gzip.on('end', () => {
          if (closed) return
          try {
            controller.close()
          } catch {
            /* already closed */
          }
          safeClose()
        })
        gzip.on('error', () => safeClose())
        const timer = setInterval(() => {
          if (closed) {
            clearInterval(timer)
            return
          }
          if (Date.now() > deadline) {
            clearInterval(timer)
            try {
              gzip.end()
            } catch {
              safeClose()
            }
            return
          }
          const payload = 'x'.repeat(64)
          try {
            for (let i = 0; i < 200 && !closed; i += 1) {
              gzip.write(`data: {"choices":[{"delta":{"content":"${payload}"}}]}\n\n`)
            }
          } catch {
            clearInterval(timer)
            safeClose()
          }
        }, 50)
      },
      cancel() {
        safeClose()
        try {
          gzip.destroy()
        } catch {
          /* already destroyed */
        }
      },
    })
    return new Response(stream, {
      headers: { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' },
    })
  },
})

let loadStartedAt: number | null = null
let loadFinishedAt: number | null = null
let loadPromise: Promise<void> | null = null

seam.app.post('/seam/gateway-start-load', (c) => {
  if (!loadPromise) {
    const registered = gateway.registerSession({
      targetBaseUrl: `http://127.0.0.1:${upstream.port}`,
      sessionId: 1,
      taskId: 1,
      agentId: 1,
      runtimeType: 'claude',
      providerId: 1,
      modelApi: 'openai.chat',
      proxy: {},
    })
    if (!registered) return c.json({ started: false, reason: 'register-failed' }, 500)
    loadStartedAt = Date.now()
    loadPromise = (async () => {
      const response = await fetch(`${registered.rewrittenBaseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-x', stream: true }),
        duplex: 'half',
      } as RequestInit)
      const reader = response.body?.getReader()
      if (reader) {
        for (;;) {
          const next = await reader.read()
          if (next.done) break
        }
      }
      loadFinishedAt = Date.now()
      log('SEAM_GATEWAY_LOAD_DONE')
    })().catch((error) => log(`SEAM_GATEWAY_LOAD_ERROR ${String(error)}`))
  }
  return c.json({ started: true, startedAt: loadStartedAt })
})

seam.app.get('/seam/gateway-load-status', (c) =>
  c.json({
    running: loadStartedAt !== null && loadFinishedAt === null,
    startedAt: loadStartedAt,
    finishedAt: loadFinishedAt,
  }),
)

process.on('exit', () => {
  seam.cleanup()
  try {
    upstream.stop(true)
  } catch {
    /* already stopped */
  }
})

const client = new DaemonTunnelClient({
  serverUrl,
  computerId,
  computerToken,
  instanceId,
  app: seam.app,
})

let stopping = false
async function loop(): Promise<void> {
  while (!stopping) {
    try {
      const connection = await client.connect()
      log('SEAM_REGISTERED')
      const info = await connection.closed
      log(`SEAM_CLOSED ${info.kind} ${info.code}`)
      if (info.kind === 'deleted' || info.kind === 'superseded' || info.kind === 'token_invalid')
        return
    } catch (error) {
      log(`SEAM_CONNECT_ERROR ${error instanceof Error ? error.message : String(error)}`)
    }
    if (!stopping) await new Promise((resolve) => setTimeout(resolve, 100))
  }
}
void loop()

const shutdown = () => {
  stopping = true
  process.exit(0)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
