import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { type ZodType, z } from 'zod'
import type { IRuntimeSession } from '../interface'
import { runtimeInfoFromContextUsage } from '../runtime-info'
import { CommittedWatermarkNotifier } from './committed-watermark-notifier'
import type { WorkerLoadResult } from './worker-entry-adapter'
import {
  EmptyWorkerControlSchema,
  RuntimeInterruptFailedError,
  RuntimeWorkerResumeInvalidError,
  WorkerCloseSchema,
  WorkerInputSchema,
  type WorkerStartConfig,
  WorkerStartConfigSchema,
} from './worker-protocol'

export interface WorkerServerOptions {
  sessionId: number
  workerInstanceId: string
  daemonBaseUrl: string
  loadSession(
    config: WorkerStartConfig,
    context: { daemonBaseUrl: string },
  ): Promise<WorkerLoadResult>
  fetchImpl?: typeof fetch
}

export interface WorkerServerHandle {
  start(): Promise<number>
  readonly closed: Promise<void>
}

interface ActiveWorkerSession {
  runtime: IRuntimeSession
  runtimeType: string
  session: import('./worker-session').WorkerSession
}

const MAX_BODY_BYTES = 8 * 1024 * 1024

class DaemonCallbackError extends Error {
  readonly retryable: boolean
  constructor(
    readonly code: string,
    message: string,
    readonly data: unknown,
    retryable: boolean,
  ) {
    super(message)
    this.name = 'DaemonCallbackError'
    this.retryable = retryable
  }
}

export function createWorkerServer(options: WorkerServerOptions): WorkerServerHandle {
  const fetchImpl = options.fetchImpl ?? fetch
  let active: ActiveWorkerSession | undefined
  let fatalError: unknown
  let closeStarted = false

  const server = createServer((request, response) => {
    void dispatch(request, response).catch((error) => {
      const invalid = error instanceof z.ZodError || error instanceof SyntaxError
      sendWorkerError(
        response,
        500,
        invalid ? 'InvalidParams' : 'InternalError',
        invalid ? 'Invalid worker request' : describeWorkerError(error),
      )
    })
  })
  const closed = new Promise<void>((resolve, _reject) =>
    server.once('close', () => {
      resolve()
    }),
  )

  async function dispatch(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST' || !request.url) {
      sendWorkerError(response, 404, 'MethodNotFound', 'Worker method not found')
      return
    }
    if (fatalError !== undefined) throw fatalError

    const path = new URL(request.url, 'http://127.0.0.1').pathname
    if (!active) {
      sendWorkerError(response, 409, 'SessionNotReady', 'Worker session is not ready')
      return
    }
    if (path === '/api/worker/input') {
      const input = WorkerInputSchema.parse(await readJson(request))
      sendJson(response, 200, await active.session.input(input))
      return
    }
    if (path === '/api/worker/interrupt') {
      EmptyWorkerControlSchema.parse(await readJson(request))
      // 中断是「请求」不是「已停止」：立即受理，投递与 turn 终态在后台完成。
      // 适配器报「预算内未收口」时，Session 生命周期归 Daemon：请它走既有 close
      // 正常结束 Session，下一条消息从 checkpoint 在新进程里恢复。
      // 失败一律 fail-loud：写失败终态并收尾 worker；非 RIF 的意外错误与既有
      // output-consumer 致命路径同源处理，不再同步回 500 而让 turn 继续悬挂。
      const workerSession = active.session
      void workerSession
        .interrupt()
        .then(async (outcome) => {
          if (outcome.settled) return
          try {
            await postDaemon(
              '/api/daemon/runtimeWorker/interruptUnsettled',
              { sessionId: options.sessionId, workerInstanceId: options.workerInstanceId },
              z.null(),
            )
          } catch (error) {
            console.error('[runtime-worker] interrupt-unsettled notification failed:', error)
          }
        })
        .catch(async (error) => {
          if (!(error instanceof RuntimeInterruptFailedError)) fatalError = error
          try {
            await workerSession.fail(error)
          } catch (cleanupError) {
            console.error('[runtime-worker] interrupt failure cleanup failed:', cleanupError)
          } finally {
            server.close()
          }
        })
      sendJson(response, 200, null)
      return
    }
    if (path === '/api/worker/contextUsage') {
      EmptyWorkerControlSchema.parse(await readJson(request))
      const usage = (await active.runtime.getContextUsage?.()) ?? {
        status: 'unavailable',
        reason: 'sdk_not_supported',
        message: '当前 Runtime 暂不支持上下文窗口用量查询。',
      }
      sendJson(response, 200, usage)
      return
    }
    if (path === '/api/worker/runtimeInfo') {
      EmptyWorkerControlSchema.parse(await readJson(request))
      const usage = (await active.runtime.getContextUsage?.()) ?? {
        status: 'unavailable' as const,
        reason: 'sdk_not_supported' as const,
        message: '当前 Runtime 暂不支持会话信息查询。',
      }
      sendJson(response, 200, runtimeInfoFromContextUsage(active.runtimeType, usage))
      return
    }
    if (path === '/api/worker/close') {
      if (closeStarted) {
        sendWorkerError(response, 409, 'InvalidRequest', 'Worker close already started')
        return
      }
      const closeOptions = WorkerCloseSchema.parse(await readJson(request))
      closeStarted = true
      try {
        const result = await active.session.close(closeOptions)
        await sendJsonAndWait(response, 200, result)
      } catch (error) {
        await sendJsonAndWait(response, 500, {
          code: 'InternalError',
          message: describeWorkerError(error),
        })
      } finally {
        server.close()
      }
      return
    }
    sendWorkerError(response, 404, 'MethodNotFound', `Worker method not found: ${path}`)
  }

  async function postDaemon<T>(path: string, body: unknown, schema: ZodType<T>): Promise<T> {
    const response = await fetchImpl(`${options.daemonBaseUrl}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5_000),
    })
    const text = await response.text()
    if (!response.ok) {
      let body: unknown
      try {
        body = text === '' ? undefined : JSON.parse(text)
      } catch {
        throw new Error(`daemon callback ${path} failed with HTTP ${response.status}: ${text}`)
      }
      if (body && typeof body === 'object' && 'code' in body && 'message' in body) {
        const errorBody = body as { code: unknown; message: unknown; data?: unknown }
        if (typeof errorBody.code === 'string' && typeof errorBody.message === 'string') {
          throw new DaemonCallbackError(
            errorBody.code,
            `daemon callback ${path} failed: ${errorBody.message}`,
            errorBody.data,
            errorBody.code !== 'MessageProjectionFailed' && errorBody.code !== 'SessionNotFound',
          )
        }
      }
      throw new Error(`daemon callback ${path} failed with HTTP ${response.status}: ${text}`)
    }
    let parsed: unknown
    try {
      parsed = text === '' ? null : JSON.parse(text)
    } catch (error) {
      throw new Error(`daemon callback ${path} returned invalid JSON`, { cause: error })
    }
    return schema.parse(parsed)
  }

  return {
    closed,
    async start(): Promise<number> {
      await listenLoopback(server)
      const address = server.address() as AddressInfo
      const port = address.port
      let config: WorkerStartConfig | undefined
      let startupReported = false
      try {
        config = await postDaemon(
          '/api/daemon/runtimeWorker/bootstrap',
          {
            sessionId: options.sessionId,
            workerInstanceId: options.workerInstanceId,
            port,
          },
          WorkerStartConfigSchema,
        )
        if (
          config.sessionId !== options.sessionId ||
          config.workerInstanceId !== options.workerInstanceId
        ) {
          throw new Error(`worker session mismatch: ${config.sessionId}`)
        }
        const { SessionMessageWriter } = await import('../../session/message-store/sqlite-store')
        const { appendWorkerFailureTerminal, WorkerSession } = await import('./worker-session')
        const writer = new SessionMessageWriter(config.sessionId, config.messageStorePath)
        let runtime: IRuntimeSession
        let warnings: string[]
        try {
          const loaded = await options.loadSession(config, { daemonBaseUrl: options.daemonBaseUrl })
          runtime = loaded.runtime
          warnings = loaded.warnings
        } catch (error) {
          if (isResumeInvalidError(error)) {
            writer.close()
            await postDaemon(
              '/api/daemon/runtimeWorker/startupResult',
              {
                status: 'resume-invalid',
                sessionId: options.sessionId,
                workerInstanceId: options.workerInstanceId,
                reason: error.reason,
                message: error.message,
              },
              z.null(),
            )
            startupReported = true
            setImmediate(() => server.close())
            throw error
          }
          const errors: unknown[] = [error]
          try {
            appendWorkerFailureTerminal({
              writer,
              runtimeType: config.runtimeType,
              error,
              code: 'RUNTIME_WORKER_START_FAILED',
              message: error instanceof Error ? error.message : String(error),
              workerInstanceId: options.workerInstanceId,
            })
          } catch (persistError) {
            errors.push(persistError)
          }
          try {
            writer.close()
          } catch (closeError) {
            errors.push(closeError)
          }
          if (errors.length === 1) throw error
          throw new AggregateError(errors, 'runtime Worker session load failed')
        }
        const notifier = new CommittedWatermarkNotifier({
          send: (committedThrough) =>
            postDaemon(
              '/api/daemon/runtimeWorker/messageCommitted',
              {
                sessionId: options.sessionId,
                workerInstanceId: options.workerInstanceId,
                committedThrough,
              },
              z.null(),
            ).then(() => undefined),
          onError: (error) =>
            console.error('[runtime-worker] committed watermark notification failed:', error),
        })
        const session = new WorkerSession({
          session: runtime,
          runtimeType: config.runtimeType,
          writer,
          workerInstanceId: options.workerInstanceId,
          notifyCommitted: (committedThrough) => notifier.notify(committedThrough),
        })
        active = { runtime, runtimeType: config.runtimeType, session }
        void session.startOutputConsumer().catch(async (error) => {
          fatalError = error
          try {
            await session.fail(error)
          } catch (cleanupError) {
            console.error('[runtime-worker] event stream cleanup failed:', cleanupError)
          } finally {
            server.close()
          }
        })
        await postDaemon(
          '/api/daemon/runtimeWorker/startupResult',
          {
            status: 'started',
            sessionId: options.sessionId,
            workerInstanceId: options.workerInstanceId,
            runtimeSessionId: runtime.runtimeSessionId,
            warnings,
          },
          z.null(),
        )
        startupReported = true
        return port
      } catch (error) {
        const errors: unknown[] = [error]
        if (active) {
          try {
            await active.session.fail(error)
          } catch (cleanupError) {
            errors.push(cleanupError)
          }
        }
        server.close()
        if (config && !startupReported) {
          try {
            await postDaemon(
              '/api/daemon/runtimeWorker/startupResult',
              {
                status: 'failed',
                sessionId: options.sessionId,
                workerInstanceId: options.workerInstanceId,
                message: error instanceof Error ? error.message : String(error),
              },
              z.null(),
            )
          } catch (reportError) {
            errors.push(reportError)
          }
        }
        try {
          await closed
        } catch (closeError) {
          errors.push(closeError)
        }
        if (errors.length === 1) throw error
        throw new AggregateError(errors, 'runtime Worker startup failed')
      }
    },
  }
}

/** Worker 控制面的失败原因必须原样可见；AggregateError 拍平内部原因，避免只剩泛化文案。 */
export function describeWorkerError(error: unknown): string {
  if (error instanceof AggregateError) {
    const inner = error.errors.map((item) => describeWorkerError(item)).filter(Boolean)
    if (inner.length > 0) return inner.join('; ')
  }
  return error instanceof Error ? error.message : String(error)
}

function isResumeInvalidError(
  error: unknown,
): error is Error & { reason: 'not_found' | 'corrupt' | 'incompatible' } {
  if (!(error instanceof RuntimeWorkerResumeInvalidError)) return false
  const reason = (error as Error & { reason?: unknown }).reason
  return reason === 'not_found' || reason === 'corrupt' || reason === 'incompatible'
}

function listenLoopback(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => reject(error)
    server.once('error', onError)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', onError)
      resolve()
    })
  })
}

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('worker request body too large')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return null
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function sendJson(response: ServerResponse, status: number, body: unknown): void {
  if (response.headersSent || response.destroyed) return
  response.writeHead(status, { 'content-type': 'application/json' })
  response.end(JSON.stringify(body))
}

function sendWorkerError(
  response: ServerResponse,
  status: number,
  code: string,
  message: string,
): void {
  sendJson(response, status, { code, message })
}

/**
 * Keep the Worker alive until Bun has flushed the one-shot close response.
 * Closing the control listener right after response.end() (even via setImmediate)
 * can reset the loopback socket to ECONNRESET under Bun, misreporting a normal
 * daemon shutdown as RUNTIME_WORKER_CLOSE_FAILED/dead.
 */
export function sendJsonAndWait(
  response: ServerResponse,
  status: number,
  body: unknown,
): Promise<void> {
  if (response.headersSent || response.destroyed) return Promise.resolve()
  return new Promise((resolve) => {
    let settled = false
    const finish = () => {
      if (settled) return
      settled = true
      response.off('finish', finish)
      response.off('close', finish)
      resolve()
    }
    response.once('finish', finish)
    response.once('close', finish)
    response.writeHead(status, {
      'content-type': 'application/json',
      connection: 'close',
    })
    response.end(JSON.stringify(body))
  })
}
