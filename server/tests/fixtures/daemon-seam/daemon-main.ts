/**
 * walking skeleton 的 Daemon 侧：真实 Bun + 真实 Hono app.fetch + h2 server over WS 双工。
 *
 * 由 server 的 vitest 测试用 Bun 子进程拉起；不接线任何生产启动路径（那是 PR2/PR3）。
 * 这里用 PR1 的 message/send 桥接（无完整背压），仅作 PR1 walking skeleton 的接缝对照；
 * PR2 的真实客户端见 daemon-tunnel-client-main.ts。
 */
import { createServer as createHttp2Server } from 'node:http2'
import { Duplex } from 'node:stream'
import { WebSocket } from 'ws'
import { buildSeamApp, type SeamApp } from './app'
import { stripHopByHopHeaders } from './hop-by-hop'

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
 * 这里用公开的 message/send 事件桥接一个 Duplex；PR2 的正式客户端在
 * daemon/src/transport/tunnel-duplex.ts 里实现了完整背压。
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
const verifyInstanceId = process.env.SEAM_VERIFY_INSTANCE_ID

async function handleStream(
  app: SeamApp['app'],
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
  if (process.env.SEAM_HANG_PATH && path === process.env.SEAM_HANG_PATH) {
    log(`SEAM_HANG ${path}`)
    return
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

let openConnections = 0

/** 打开一条独立的 Daemon 连接（自己的 app/h2/WS）；同一进程可开多条用于并发注册测试。 */
function openConnection(connectionInstanceId: string): void {
  const seam = buildSeamApp({
    computerId,
    instanceId: connectionInstanceId,
    computerToken,
    verifyInstanceId,
  })
  process.on('exit', () => seam.cleanup())
  const h2 = createHttp2Server()
  h2.on('error', (error) => log(`SEAM_H2_ERROR ${String(error)}`))
  h2.on('stream', (stream, headers) => {
    void handleStream(seam.app, stream, headers)
  })
  openConnections += 1
  const ws = new WebSocket(serverWsUrl, {
    headers: {
      authorization: `Computer ${computerToken}`,
      'x-beecodeai-computer-id': String(computerId),
      'x-beecodeai-instance-id': connectionInstanceId,
      'x-beecodeai-platform': process.platform,
      'x-beecodeai-arch': process.arch,
    },
  })
  ws.on('open', () => {
    const duplex = webSocketDuplex(ws)
    ;(h2 as unknown as { emit: (event: string, socket: unknown) => void }).emit(
      'connection',
      duplex,
    )
    log('SEAM_READY')
  })
  ws.on('close', (code, reason) => {
    log(`SEAM_CLOSE ${code} ${reason.toString()}`)
    openConnections -= 1
    if (openConnections <= 0) setTimeout(() => process.exit(0), 5)
  })
  ws.on('error', (error) => log(`SEAM_WS_ERROR ${String(error)}`))
}

openConnection(instanceId)
const secondInstanceId = process.env.SEAM_SECOND_INSTANCE_ID
if (secondInstanceId) {
  const delayMs = Number(process.env.SEAM_SECOND_DELAY_MS ?? '50')
  setTimeout(() => openConnection(secondInstanceId), delayMs)
}
process.on('SIGTERM', () => process.exit(0))
process.on('SIGINT', () => process.exit(0))
