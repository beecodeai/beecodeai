/**
 * PR2 端到端 fixture：真实 Daemon 隧道客户端（daemon/src/transport/daemon-tunnel-client）
 * + 真实 Hono app，由 server 的 vitest 用 Bun 子进程拉起。
 *
 * 与 daemon-main.ts 的 PR1 walking skeleton 区别：这里跑的是生产隧道客户端
 * （Bun 原生 WebSocket + 自桥 Duplex + 完整背压），不是测试专用的 message/send 桥接。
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
  onRegistered: () => log('SEAM_REGISTERED'),
})

const connection = await client.connect()
log('SEAM_READY')
void connection.closed.then((info) => {
  log(`SEAM_CLOSED ${info.kind} ${info.code}`)
})

const shutdown = () => {
  connection.close()
  setTimeout(() => process.exit(0), 20)
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)
