/**
 * Goose ACP 客户端连接工厂
 *
 * 创建 ndJson stream + ClientSideConnection + handler 注册，
 * 封装 ACP SDK 的样板代码。
 */

import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { resolveNodeScriptEntry, resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import { terminateGooseProcess, withGooseTimeout } from './process-cleanup'

/** Goose provider 配置 */
// The first ACP reply waits for a cold child; control calls keep their shorter deadline.
const GOOSE_ACP_INITIALIZE_TIMEOUT_MS = 5_000

export interface GooseConfig {
  /** GOOSE_PROVIDER 值；内置模式下不设置，由 goose 自身配置决定。 */
  provider?: string
  /** GOOSE_MODEL 值；内置模式下不设置，由 goose 自身配置决定。 */
  model?: string
  /** 额外环境变量（API key 等） */
  env: Record<string, string>
}

/** session/update 回调 */
export type SessionUpdateHandler = (update: Record<string, unknown>) => void

/** ACP 连接封装 */
export interface GooseConnection {
  /** SDK 连接对象 */
  conn: acp.ClientSideConnection
  /** 子进程 */
  proc: ChildProcess
  /** 注册 session/update 回调 */
  onUpdate(handler: SessionUpdateHandler): void
}

/**
 * 创建 Goose ACP 连接。
 *
 * spawn goose acp 子进程 → ndJsonStream → ClientSideConnection →
 * 注册 ACP 基础 handlers（permission/sessionUpdate）→ initialize
 */
export async function createGooseConnection(
  config: GooseConfig,
  workdir: string,
  executable: string,
): Promise<GooseConnection> {
  // 1. spawn goose acp 子进程
  // --with-builtin developer 确保 Goose 有文件读写、shell 执行等基础工具
  // goose 的 bin 是 `#!/usr/bin/env node`，Windows 上则是 npm .cmd shim。用引擎
  // Node 显式执行真实 JS 入口，避免任务 workdir 的 PATH 劫持 shebang。
  const entry = resolveNodeScriptEntry(executable)
  let launchExecutable = executable
  let gooseArgs = ['acp', '--with-builtin', 'developer']
  if (entry) {
    const node = await resolveSessionStartupProduct('node')
    if (!node) throw new Error('Goose 需要 Node.js：无法在部署环境找到 node')
    launchExecutable = node.executable
    gooseArgs = [entry, 'acp', '--with-builtin', 'developer']
  }
  const proc = spawn(launchExecutable, gooseArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      // Base on the product-provider-stripped environment so builtin mode cannot
      // inherit host-level provider variables that the merge alone would keep.
      ...stripRuntimeProviderEnv(process.env as Record<string, string>),
      ...(config.provider ? { GOOSE_PROVIDER: config.provider } : {}),
      ...(config.model ? { GOOSE_MODEL: config.model } : {}),
      GOOSE_MODE: 'auto',
      GOOSE_DISABLE_SESSION_NAMING: 'true',
      ...config.env,
    },
    cwd: workdir,
  })

  // 收集 spawn 错误（进程不存在、启动失败等）
  const spawnErrors: Error[] = []
  let rejectSpawnFailure!: (error: Error) => void
  const spawnFailure = new Promise<never>((_resolve, reject) => {
    rejectSpawnFailure = reject
  })
  const onSpawnError = (err: Error): void => {
    spawnErrors.push(err)
    rejectSpawnFailure(err)
  }
  const onSpawnExit = (code: number | null): void => {
    if (code !== null && code !== 0) {
      const error = new Error(`goose acp exited with code ${code}`)
      spawnErrors.push(error)
      rejectSpawnFailure(error)
    }
  }
  proc.on('error', onSpawnError)
  proc.on('exit', onSpawnExit)

  try {
    // 2. ndJson stream
    // Node.js Readable.toWeb() 的 ReadableStream 类型与现代 WHATWG 类型有细微差异
    // （ArrayBuffer vs ArrayBufferLike），但不影响运行时行为。
    // biome-ignore lint/suspicious/noExplicitAny: Node.js stream types vs WHATWG mismatch
    const stdinWeb = Writable.toWeb(proc.stdin) as any
    // biome-ignore lint/suspicious/noExplicitAny: Node.js stream types vs WHATWG mismatch
    const stdoutWeb = Readable.toWeb(proc.stdout) as any
    const stream = acp.ndJsonStream(stdinWeb, stdoutWeb)

    // 3. session/update 回调管理
    let updateHandler: SessionUpdateHandler | null = null

    // 4. 创建 ClientSideConnection
    const conn = new acp.ClientSideConnection(
      () => ({
        sessionUpdate(params) {
          const update = (params as Record<string, unknown>).update as
            | Record<string, unknown>
            | undefined
          if (update && updateHandler) {
            updateHandler(update)
          }
        },
        requestPermission(params: unknown) {
          // 默认自动允许，找 allow_once / allow_always
          const p = params as Record<string, unknown>
          const options = (p.options as Array<Record<string, unknown>>) ?? []
          const allowOption =
            options.find((o) => (o.kind as string) === 'allow_always') ??
            options.find((o) => (o.kind as string) === 'allow_once')
          return allowOption
            ? {
                outcome: {
                  outcome: 'selected' as const,
                  optionId: String(allowOption.optionId),
                },
              }
            : {
                outcome: {
                  outcome: 'cancelled' as const,
                },
              }
        },
      }),
      stream,
    )

    // 5. initialize（race 进程错误 + 有界超时）
    // 如果 spawn 失败，initialize 可能在 `goose: command not found` 等场景挂起
    await withGooseTimeout(
      Promise.race([
        conn.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {},
        }),
        spawnFailure,
      ]),
      'initialize',
      GOOSE_ACP_INITIALIZE_TIMEOUT_MS,
    )

    // 如果 initialize 成功了但进程已经退出，说明 initialize 之后立刻崩溃
    if (proc.exitCode != null || proc.signalCode != null) {
      throw new Error(
        `goose acp exited during initialize: code=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? 'null'}`,
      )
    }

    // 移除临时监听器
    proc.off('error', onSpawnError)
    proc.off('exit', onSpawnExit)

    return {
      conn,
      proc,
      onUpdate(handler: SessionUpdateHandler) {
        updateHandler = handler
      },
    }
  } catch (err) {
    // 构造有用的错误信息
    const spawnMsg = spawnErrors.length > 0 ? spawnErrors.map((e) => e.message).join('; ') : ''
    const baseMsg = err instanceof Error ? err.message : String(err)
    const hint = spawnMsg
      ? `\n  Spawn errors: ${spawnMsg}\n  Ensure 'goose' is installed (goose --version) and in PATH`
      : `\n  Ensure 'goose' is installed (goose --version) and in PATH`

    const primary = new Error(`GooseRuntime: failed to connect: ${baseMsg}${hint}`)
    try {
      await terminateGooseProcess(proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'Goose ACP connection failed and cleanup failed',
      )
    }
    throw primary
  }
}
