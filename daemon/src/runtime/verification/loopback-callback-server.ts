import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { RuntimeWorkerRegistry } from '../worker/runtime-worker-registry'
import type { WorkerStartupResult } from '../worker/worker-protocol'

type CallbackRegistry = Pick<
  RuntimeWorkerRegistry,
  'attach' | 'bootstrap' | 'reportStartupResult' | 'reportCommitted'
>

export interface RuntimeVerificationCallbackServer {
  readonly baseUrl: string
  close(): Promise<void>
}

export async function startRuntimeVerificationCallbackServer(
  registry: CallbackRegistry,
  options: {
    readonly onAttach?: (attachment: {
      readonly sessionId: number
      readonly pid: number
      readonly workerInstanceId: string
    }) => void
  } = {},
): Promise<RuntimeVerificationCallbackServer> {
  const server = createServer(async (request, response) => {
    try {
      if (request.method !== 'POST') {
        writeJson(response, 400, { code: 'MethodNotFound', message: 'Method not found' })
        return
      }
      const body = await readJsonBody(request)
      const action = request.url?.replace('/api/daemon/runtimeWorker/', '')
      let result: unknown = null
      if (action === 'attach') {
        await registry.attach(body.sessionId, body.pid, body.workerInstanceId)
        options.onAttach?.({
          sessionId: body.sessionId,
          pid: body.pid,
          workerInstanceId: body.workerInstanceId,
        })
      } else if (action === 'bootstrap') {
        result = await registry.bootstrap(body.sessionId, body.port, body.workerInstanceId)
      } else if (action === 'startupResult') {
        registry.reportStartupResult(
          body.sessionId,
          body as unknown as WorkerStartupResult,
          body.workerInstanceId,
        )
      } else if (action === 'messageCommitted') {
        registry.reportCommitted(body.sessionId, body.committedThrough, body.workerInstanceId)
      } else {
        writeJson(response, 400, { code: 'MethodNotFound', message: 'Method not found' })
        return
      }
      writeJson(response, 200, result)
    } catch {
      writeJson(response, 400, { code: 'InternalError', message: 'Internal error' })
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      ),
  }
}

async function readJsonBody(
  request: import('node:http').IncomingMessage,
): Promise<Record<string, never>> {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.from(chunk))
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, never>
}

function writeJson(
  response: import('node:http').ServerResponse,
  status: number,
  value: unknown,
): void {
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(value))
}
