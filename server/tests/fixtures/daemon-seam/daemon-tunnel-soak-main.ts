/**
 * 隧道 soak fixture：真实 Daemon 隧道客户端 + 真实 Hono app，并在连接关闭后重连。
 * 仅用于 soak（短烟测与后续 4h 长跑）；不是生产启动路径。
 */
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
const largeBytes = Number(process.env.SEAM_LARGE_BYTES ?? '0')

const seam = buildSeamApp({
  computerId,
  instanceId,
  computerToken,
  largeBytes,
  onLargeStreamCancel: () => log('SEAM_STREAM_CANCELLED'),
})
process.on('exit', () => {
  seam.cleanup()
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
      log(`SEAM_CLOSED ${info.kind} ${info.code} ${JSON.stringify(info.reason ?? '')}`)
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
