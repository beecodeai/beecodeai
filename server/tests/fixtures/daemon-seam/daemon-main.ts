/**
 * walking skeleton 的 Daemon 侧：真实 Bun + 真实 Hono app.fetch + h2 server over WS 双工。
 *
 * 由 server 的 vitest 测试用 Bun 子进程拉起；不接线任何生产启动路径（那是 PR2/PR3）。
 */
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { createServer as createHttp2Server } from 'node:http2'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import { buildApp } from '../../../../daemon/src/app-builder'
import { createRouter } from '../../../../daemon/src/router-setup'
import { SessionStreamBuffer } from '../../../../daemon/src/session/buffer'
import { SessionMessageWriter } from '../../../../daemon/src/session/message-store/sqlite-store'
import { SessionRegistry } from '../../../../daemon/src/session/registry'
import { SessionManager } from '../../../../daemon/src/session-manager/session-manager'
import { stripHopByHopHeaders } from './hop-by-hop'
import { SEAM_BINARY_PAYLOAD, SEAM_SESSION_ID } from './payload'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`missing env ${name}`)
  return value
}

function log(line: string): void {
  process.stdout.write(`${line}\n`)
}

/**
 * Bun 的 ws 兼容层不支持 createWebSocketStream（Bun 1.4.2 抛 Not supported yet in Bun），
 * 这里用公开的 message/send 事件桥接一个 Duplex；PR2 的正式客户端需要更完整的背压实现。
 */
function webSocketDuplex(ws: WebSocket): Duplex {
  const duplex = new Duplex({
    read() {},
    write(chunk: Buffer, _encoding, callback) {
      try {
        ws.send(chunk)
        callback()
      } catch (error) {
        callback(error as Error)
      }
    },
    final(callback) {
      try {
        ws.close()
      } catch {
        /* already closed */
      }
      callback()
    },
    destroy(error, callback) {
      try {
        ws.close()
      } catch {
        /* already closed */
      }
      callback(error)
    },
  })
  ws.binaryType = 'arraybuffer'
  ws.on('message', (data: ArrayBuffer | Buffer) => {
    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)
    if (!duplex.push(buffer)) (ws as unknown as { pause?: () => void }).pause?.()
  })
  ws.on('close', () => duplex.push(null))
  ws.on('error', (error: Error) => duplex.destroy(error))
  return duplex
}

const serverWsUrl = required('SEAM_SERVER_WS_URL')
const computerId = Number(required('SEAM_COMPUTER_ID'))
const instanceId = required('SEAM_INSTANCE_ID')
const computerToken = required('SEAM_COMPUTER_TOKEN')

const dir = await mkdtemp(join(tmpdir(), 'daemon-seam-'))
process.on('exit', () => {
  try {
    rmSync(dir, { recursive: true, force: true })
  } catch {
    /* best-effort temp cleanup */
  }
})
const storePath = join(dir, 'session.sqlite')
const writer = new SessionMessageWriter(SEAM_SESSION_ID, storePath)
writer.append(
  {
    runtimeType: 'claude',
    kind: 'raw',
    contentType: 'user_prompt',
    refSeq: null,
    content: '{}',
  },
  [
    {
      runtimeType: 'claude',
      kind: 'normalized',
      contentType: 'user_prompt',
      refSeq: null,
      content: JSON.stringify({ text: 'seam-replay' }),
    },
  ],
)
const buffer = new SessionStreamBuffer(SEAM_SESSION_ID)
const registry = new SessionRegistry({ idleTimeoutMs: 0 })
const manager = new SessionManager({
  prepare: async () => ({ close: async () => undefined, status: () => 'idle' }),
  resolveMessageStorePath: async () => storePath,
  resolveLiveBuffer: () => buffer,
})
const binary = Buffer.from(SEAM_BINARY_PAYLOAD, 'utf8')
const router = createRouter({
  sessionManager: manager,
  getComputerIdentity: () => ({ computerId, instanceId }),
  workfileOperations: {
    validate: async () => ({ canonicalPath: '/seam/file.bin', filename: 'file.bin' }),
    open: async () => ({
      stream: new Blob([binary]).stream(),
      body: binary,
      sizeBytes: binary.length,
    }),
  },
})
const app = buildApp({
  registry,
  router,
  instanceId,
  sessionManager: manager,
  getComputerConfig: () => ({ computerId, serverUrl: 'http://127.0.0.1:1', computerToken }),
})

const h2 = createHttp2Server()
h2.on('error', (error) => log(`SEAM_H2_ERROR ${String(error)}`))
h2.on('stream', (stream, headers) => {
  void handleStream(stream, headers)
})

async function handleStream(
  stream: import('node:http2').ServerHttp2Stream,
  headers: import('node:http2').IncomingHttpHeaders,
): Promise<void> {
  const method = String(headers[':method'] ?? 'GET')
  const path = String(headers[':path'] ?? '/')
  const abort = new AbortController()
  stream.on('aborted', () => {
    abort.abort()
    log(`SEAM_ABORTED ${path}`)
  })
  const requestHeaders = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (name.startsWith(':')) continue
    if (Array.isArray(value)) for (const item of value) requestHeaders.append(name, item)
    else if (value !== undefined) requestHeaders.append(name, String(value))
  }
  const chunks: Buffer[] = []
  try {
    for await (const chunk of stream) chunks.push(Buffer.from(chunk))
  } catch {
    return
  }
  let response: Response
  try {
    response = await app.fetch(
      new Request(`http://daemon.tunnel${path}`, {
        method,
        headers: requestHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : Buffer.concat(chunks),
        signal: abort.signal,
      }),
    )
  } catch (error) {
    log(`SEAM_APP_ERROR ${path} ${String(error)}`)
    stream.respond({ ':status': 500 })
    stream.end()
    return
  }
  const out: Record<string, string> = {}
  stripHopByHopHeaders(response.headers).forEach((value, name) => {
    out[name] = value
  })
  stream.respond({ ':status': response.status, ...out })
  if (response.body) {
    try {
      for await (const chunk of response.body) {
        if (!stream.write(chunk)) await new Promise((resolve) => stream.once('drain', resolve))
      }
    } catch {
      log(`SEAM_STREAM_ERROR ${path}`)
    }
  }
  if (!stream.writableEnded) stream.end()
}

const ws = new WebSocket(serverWsUrl, {
  headers: {
    authorization: `Computer ${computerToken}`,
    'x-beecodeai-computer-id': String(computerId),
    'x-beecodeai-instance-id': instanceId,
    'x-beecodeai-platform': process.platform,
    'x-beecodeai-arch': process.arch,
  },
})
ws.on('open', () => {
  const duplex = webSocketDuplex(ws)
  ;(h2 as unknown as { emit: (event: string, socket: unknown) => void }).emit('connection', duplex)
  log('SEAM_READY')
})
ws.on('close', (code, reason) => {
  log(`SEAM_CLOSE ${code} ${reason.toString()}`)
  setTimeout(() => process.exit(0), 5)
})
ws.on('error', (error) => log(`SEAM_WS_ERROR ${String(error)}`))
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
