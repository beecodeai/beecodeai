import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { ANTIGRAVITY_CLI_ARGS, type AntigravityEnvironmentPlan } from './config'
import {
  ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
  terminateAntigravityProcess,
  withAntigravityTimeout,
} from './process-cleanup'

export type SessionUpdateHandler = (update: Record<string, unknown>) => void

export interface AntigravityConnection {
  conn: acp.ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: SessionUpdateHandler): void
}

export interface AntigravityConnectionConfig {
  executable: string
  env: Record<string, string>
  workdir: string
  authMethod: AntigravityEnvironmentPlan['authMethod']
  /** 仅模型目录探针使用：隔离的 CLI 配置目录，不影响已有登录/会话。 */
  geminiDir?: string
  /** 进程创建后回调（模型目录探针用它统一做总超时回收）。 */
  onSpawn?: (proc: ChildProcess) => void
}

/**
 * 创建 agy ACP 连接：spawn agy acp → ndJsonStream → ClientSideConnection →
 * 注册 permission/sessionUpdate handlers → initialize。
 */
export async function createAntigravityConnection(
  config: AntigravityConnectionConfig,
): Promise<AntigravityConnection> {
  const args = config.geminiDir
    ? [...ANTIGRAVITY_CLI_ARGS, '--gemini-dir', config.geminiDir]
    : [...ANTIGRAVITY_CLI_ARGS]
  const proc = spawn(config.executable, args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: config.env,
    cwd: config.workdir,
  })
  config.onSpawn?.(proc)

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

    // CLI 已登录时 ACP 仍可能静默登录失败。探测、新建和恢复都要显式认证。
    const methodId = config.authMethod
    if (!initialized.authMethods?.some((method) => method.id === methodId))
      throw new Error(`Google Antigravity ACP 未声明 ${methodId} 认证方式`)
    try {
      await withAntigravityTimeout(
        conn.authenticate({ methodId }),
        'authenticate',
        ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
      )
    } catch (error) {
      const reason =
        methodId === 'gemini-api-key'
          ? 'Google Antigravity 使用 Gemini API Key 认证失败，请检查 Key 与地址'
          : 'Google Antigravity 账号认证失败，请重新登录'
      throw new Error(`${reason}：${error instanceof Error ? error.message : String(error)}`, {
        cause: error,
      })
    }

    proc.off('error', onSpawnError)
    proc.off('exit', onSpawnExit)

    return {
      conn,
      proc,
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
