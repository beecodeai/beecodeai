/**
 * Goose ACP 客户端连接工厂
 *
 * 创建 ndJson stream + ClientSideConnection + handler 注册，
 * 封装 ACP SDK 的样板代码。
 */

import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, resolve } from 'node:path'
import { Readable, Writable } from 'node:stream'
import type { ReadTextFileRequest, WriteTextFileRequest } from '@agentclientprotocol/sdk'
import * as acp from '@agentclientprotocol/sdk'
import { terminateGooseProcess, withGooseTimeout } from './process-cleanup'
import { TerminalManager } from './terminal-manager'

// ─── FS helpers ─────────────────────────────────────────────────────────

/**
 * 解析文件路径。绝对路径原样返回，相对路径基于 workdir。
 */
export function resolveFsPath(rawPath: string, workdir: string): string {
  if (isAbsolute(rawPath)) return rawPath
  return resolve(workdir, rawPath)
}

/**
 * 读取文本文件内容。
 *
 * 支持 line（1-based，0 等同 1）和 limit 分页参数。
 * 文件不存在或其他 I/O 错误直接抛出。
 */
export async function handleReadTextFile(
  params: ReadTextFileRequest,
  workdir: string,
): Promise<acp.ReadTextFileResponse> {
  const absPath = resolveFsPath(params.path, workdir)
  const raw = await readFile(absPath, 'utf-8')

  const line = params.line && params.line > 0 ? params.line : 1
  const limit = params.limit ?? undefined

  if (line === 1 && limit === undefined) {
    return { content: raw }
  }

  // limit=0 表示不读取任何行
  if (limit === 0) return { content: '' }

  // 字节偏移量定位 start line（跳过前 line-1 个换行符）
  let startOffset = 0
  if (line > 1) {
    let newlinesFound = 0
    for (let i = 0; i < raw.length; i++) {
      if (raw[i] === '\n') {
        newlinesFound++
        if (newlinesFound === line - 1) {
          startOffset = i + 1
          break
        }
      }
    }
    if (newlinesFound < line - 1) return { content: '' }
  }

  // 字节偏移量定位 end（从 start 开始数 limit 个换行符）
  let endOffset = raw.length
  if (limit !== undefined) {
    let newlinesFound = 0
    for (let i = startOffset; i < raw.length; i++) {
      if (raw[i] === '\n') {
        newlinesFound++
        if (newlinesFound === limit) {
          endOffset = i + 1
          break
        }
      }
    }
  }

  return { content: raw.slice(startOffset, endOffset) }
}

/**
 * 写入文本文件内容，自动创建父目录。
 */
export async function handleWriteTextFile(
  params: WriteTextFileRequest,
  workdir: string,
): Promise<acp.WriteTextFileResponse> {
  const absPath = resolveFsPath(params.path, workdir)
  await mkdir(dirname(absPath), { recursive: true })
  await writeFile(absPath, params.content, 'utf-8')
  return {}
}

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
  /** Terminal 管理器 */
  terminalManager: TerminalManager
  /** 注册 session/update 回调 */
  onUpdate(handler: SessionUpdateHandler): void
}

/**
 * 创建 Goose ACP 连接。
 *
 * spawn goose acp 子进程 → ndJsonStream → ClientSideConnection →
 * 注册 client handlers（permission/fs/sessionUpdate）→ initialize
 */

// Test-only: log ACP handler invocations to a file.
// Guarded by BEECODEAI_INTERNAL_TEST_MODE to prevent accidental production activation.
// Does not change production behavior — only writes to the log file in test environments.
const _acpHandlerLogPath =
  process.env.BEECODEAI_INTERNAL_TEST_MODE === '1'
    ? process.env.BEECODEAI_ACP_HANDLER_LOG
    : undefined
function _logAcpHandler(name: string, params: unknown): void {
  if (!_acpHandlerLogPath) return
  try {
    appendFileSync(
      _acpHandlerLogPath,
      JSON.stringify({ handler: name, params, ts: Date.now() }) + '\n',
    )
  } catch {
    /* best-effort, never affects production */
  }
}
export async function createGooseConnection(
  config: GooseConfig,
  workdir: string,
): Promise<GooseConnection> {
  // 1. spawn goose acp 子进程
  // --with-builtin developer 确保 Goose 有文件读写、shell 执行等基础工具
  // 排除外层 agent 的身份环境变量，避免身份串扰
  const { BEECODEAI_AGENT_ID: _, BEECODEAI_TASK_ID: __, ...envWithoutIdentity } = process.env
  const proc = spawn('goose', ['acp', '--with-builtin', 'developer'], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: {
      ...envWithoutIdentity,
      GOOSE_PROVIDER: config.provider,
      GOOSE_MODEL: config.model,
      GOOSE_MODE: 'auto',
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

    // Worker root is already in the session cgroup, so all terminal descendants inherit it.
    const terminalManager = new TerminalManager()

    // 5. 创建 ClientSideConnection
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
          const allowOption = options.find(
            (o) => (o.kind as string) === 'allow_once' || (o.kind as string) === 'allow_always',
          )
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
        writeTextFile(params) {
          _logAcpHandler('writeTextFile', params)
          return handleWriteTextFile(params, workdir)
        },
        readTextFile(params) {
          _logAcpHandler('readTextFile', params)
          return handleReadTextFile(params, workdir)
        },
        createTerminal(params) {
          return terminalManager.createTerminal(params)
        },
        terminalOutput(params) {
          return terminalManager.terminalOutput(params)
        },
        waitForTerminalExit(params) {
          return terminalManager.waitForTerminalExit(params)
        },
        killTerminal(params) {
          return terminalManager.killTerminal(params)
        },
        releaseTerminal(params) {
          return terminalManager.releaseTerminal(params)
        },
      }),
      stream,
    )

    // 6. initialize（race 进程错误 + 有界超时）
    // 如果 spawn 失败，initialize 可能在 `goose: command not found` 等场景挂起
    await withGooseTimeout(
      Promise.race([
        conn.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: {
            fs: { readTextFile: true, writeTextFile: true },
            terminal: true,
          },
        }),
        spawnFailure,
      ]),
      'initialize',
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
      terminalManager,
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
