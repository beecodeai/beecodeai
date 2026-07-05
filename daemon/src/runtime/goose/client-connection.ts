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

/** Goose provider 配置 */
export interface GooseConfig {
  /** GOOSE_PROVIDER 值 */
  provider: string
  /** GOOSE_MODEL 值 */
  model: string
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
 * 注册 client handlers（permission/fs/sessionUpdate）→ initialize
 */
export async function createGooseConnection(
  config: GooseConfig,
  workdir: string,
): Promise<GooseConnection> {
  // 1. spawn goose acp 子进程
  // --with-builtin developer 确保 Goose 有文件读写、shell 执行等基础工具
  const proc = spawn('goose', ['acp', '--with-builtin', 'developer'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...process.env,
      GOOSE_PROVIDER: config.provider,
      GOOSE_MODEL: config.model,
      GOOSE_MODE: 'auto',
      ...config.env,
    },
    cwd: workdir,
  })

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
        // 默认自动允许（与 bypassPermissions 行为一致）
        // 显式找 kind='allow' 的选项，不依赖顺序
        const p = params as Record<string, unknown>
        const options = (p.options as Array<Record<string, unknown>>) ?? []
        const allowOption = options.find((o) => (o.kind as string) === 'allow') ?? options[0]
        return {
          outcome: {
            outcome: 'selected' as const,
            optionId: String(allowOption?.optionId ?? 'allow'),
          },
        }
      },
      writeTextFile(_params) {
        return {}
      },
      readTextFile(_params) {
        return { content: '' }
      },
    }),
    stream,
  )

  // 5. initialize
  await conn.initialize({
    protocolVersion: acp.PROTOCOL_VERSION,
    clientCapabilities: {
      fs: { readTextFile: true, writeTextFile: true },
      terminal: true,
    },
  })

  return {
    conn,
    proc,
    onUpdate(handler: SessionUpdateHandler) {
      updateHandler = handler
    },
  }
}
