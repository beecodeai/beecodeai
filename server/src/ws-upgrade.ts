import type { IncomingMessage, Server } from 'node:http'
import type { Duplex } from 'node:stream'

/** 单个 upgrade 监听器：由它按 path 决定 socket 归属，避免多个监听器互相 destroy。 */
export type UpgradeHandler = (req: IncomingMessage, socket: Duplex, head: Buffer) => void

export function attachUpgradeDispatcher(
  server: Server,
  handlers: Readonly<Record<string, UpgradeHandler>>,
): void {
  server.on('upgrade', (req, socket, head) => {
    let pathname: string
    try {
      pathname = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`).pathname
    } catch {
      socket.destroy()
      return
    }
    const handler = handlers[pathname]
    if (!handler) {
      socket.destroy()
      return
    }
    handler(req, socket, head)
  })
}
