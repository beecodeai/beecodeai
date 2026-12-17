import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { ANTIGRAVITY_CLI_ARGS } from './config'
import {
  ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
  terminateAntigravityProcess,
  withAntigravityTimeout,
} from './process-cleanup'

export type SessionUpdateHandler = (update: Record<string, unknown>) => void

export interface AntigravityConnection {
  conn: acp.ClientSideConnection
  proc: ChildProcess
  /** initialize 声明的认证方式（oauth-personal / gemini-api-key / agent-platform）。 */
  authMethods: string[]
  onUpdate(handler: SessionUpdateHandler): void
}

export interface AntigravityConnectionConfig {
  executable: string
  env: Record<string, string>
  workdir: string
}

/**
 * 创建 agy ACP 连接：spawn agy acp → ndJsonStream → ClientSideConnection →
 * 注册 permission/sessionUpdate handlers → initialize。
 */
export async function createAntigravityConnection(
  config: AntigravityConnectionConfig,
): Promise<AntigravityConnection> {
  const proc = spawn(config.executable, [...ANTIGRAVITY_CLI_ARGS], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: config.env,
    cwd: config.workdir,
  })

  const spawnErrors: Error[] = []
  let rejectSpawnFailure!: (error: Error) => void
  const spawnFailure = new Promise<never>((_resolve, reject) => {
    rejectSpawnFailure = reject
  })
  const onSpawnError = (error: Error): void => {
    spawnErrors.push(error)
    rejectSpawnFailure(error)
  }
  const onSpawnExit = (code: number | null): void => {
    if (code !== null && code !== 0) {
      const error = new Error(`agy acp exited with code ${code}`)
      spawnErrors.push(error)
      rejectSpawnFailure(error)
    }
  }
  proc.on('error', onSpawnError)
  proc.on('exit', onSpawnExit)

  try {
    // biome-ignore lint/suspicious/noExplicitAny: Node.js stream types vs WHATWG mismatch
    const stdinWeb = Writable.toWeb(proc.stdin) as any
    // biome-ignore lint/suspicious/noExplicitAny: Node.js stream types vs WHATWG mismatch
    const stdoutWeb = Readable.toWeb(proc.stdout) as any
    const stream = acp.ndJsonStream(stdinWeb, stdoutWeb)
    let updateHandler: SessionUpdateHandler | null = null
    const conn = new acp.ClientSideConnection(
      () => ({
        sessionUpdate(params) {
          const record = params as Record<string, unknown>
          const update = record.update as Record<string, unknown> | undefined
          if (update && updateHandler) updateHandler(update)
        },
        requestPermission(params: unknown) {
          const p = params as Record<string, unknown>
          const options = (p.options as Array<Record<string, unknown>>) ?? []
          const allowOption =
            options.find((option) => (option.kind as string) === 'allow_always') ??
            options.find((option) => (option.kind as string) === 'allow_once')
          return allowOption
            ? { outcome: { outcome: 'selected' as const, optionId: String(allowOption.optionId) } }
            : { outcome: { outcome: 'cancelled' as const } }
        },
      }),
      stream,
    )

    const initialized = await withAntigravityTimeout(
      Promise.race([
        conn.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
          },
        }),
        spawnFailure,
      ]),
      'initialize',
      ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
    )

    if (proc.exitCode != null || proc.signalCode != null)
      throw new Error(
        `agy acp exited during initialize: code=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? 'null'}`,
      )

    proc.off('error', onSpawnError)
    proc.off('exit', onSpawnExit)

    return {
      conn,
      proc,
      authMethods: (initialized.authMethods ?? []).map((method) => method.id),
      onUpdate(handler: SessionUpdateHandler) {
        updateHandler = handler
      },
    }
  } catch (error) {
    const spawnMessage = spawnErrors.map((item) => item.message).join('; ')
    const baseMessage = error instanceof Error ? error.message : String(error)
    const primary = new Error(
      `AntigravityRuntime: failed to connect: ${baseMessage}${spawnMessage ? ` (spawn: ${spawnMessage})` : ''}`,
      { cause: error },
    )
    try {
      await terminateAntigravityProcess(proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'Antigravity ACP connection failed and cleanup failed',
      )
    }
    throw primary
  }
}
