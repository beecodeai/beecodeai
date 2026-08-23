import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { closeServer } from './goose-verifier-process'

export interface WorkerCallbackBody {
  sessionId: number
  workerInstanceId: string
  pid?: number
  port?: number
  committedThrough?: number
  ok?: boolean
  error?: string
}

interface WorkerCallbackHandlers {
  attach(body: WorkerCallbackBody): Promise<void>
  bootstrap(body: WorkerCallbackBody): Promise<unknown>
  startupResult(body: WorkerCallbackBody): void
  messageCommitted(body: WorkerCallbackBody): void
}

export interface WorkerCallbackServer {
  server: Server
  port: number
  getWorkerControlPort(): number | undefined
  close(): Promise<void>
}

export async function startWorkerCallbackServer(
  handlers: WorkerCallbackHandlers,
  label: string,
): Promise<WorkerCallbackServer> {
  let workerControlPort: number | undefined
  const server = createServer(async (request, response) => {
    try {
      const chunks: Buffer[] = []
      for await (const chunk of request) chunks.push(chunk)
      const body = JSON.parse(Buffer.concat(chunks).toString()) as WorkerCallbackBody

      if (request.url === '/api/daemon/runtimeWorker/attach') {
        await handlers.attach(body)
      } else if (request.url === '/api/daemon/runtimeWorker/bootstrap') {
        workerControlPort = body.port
        const config = await handlers.bootstrap(body)
        response.writeHead(200, { 'content-type': 'application/json' })
        response.end(JSON.stringify(config))
        return
      } else if (request.url === '/api/daemon/runtimeWorker/startupResult') {
        handlers.startupResult(body)
      } else if (request.url === '/api/daemon/runtimeWorker/messageCommitted') {
        handlers.messageCommitted(body)
      }

      response.writeHead(200)
      response.end()
    } catch (error) {
      console.error(`[${label}] callback server error:`, error)
      try {
        response.writeHead(500)
        response.end()
      } catch {
        // The client may already have closed the response.
      }
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return {
    server,
    port,
    getWorkerControlPort: () => workerControlPort,
    close: () => closeServer(server),
  }
}
