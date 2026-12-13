import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import { resolveNodeScriptEntry, resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import { terminateKimiProcess, withKimiTimeout } from './process-cleanup'

export type KimiSessionUpdate = Record<string, unknown>
export type KimiSessionUpdateHandler = (update: KimiSessionUpdate) => void

// The first ACP reply waits for a cold child; control calls keep their shorter deadline.
const KIMI_ACP_INITIALIZE_TIMEOUT_MS = 5_000

export interface KimiConnection {
  conn: acp.ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: KimiSessionUpdateHandler): void
}

export async function createKimiConnection(
  env: Readonly<Record<string, string>>,
  workdir: string,
  executable: string,
): Promise<KimiConnection> {
  // kimi 在 POSIX 是原生 ELF，Windows 上是 npm .cmd shim。命中 Node 脚本入口时
  // 用引擎 Node 显式执行，避免任务 workdir 的 PATH 劫持 shebang。
  const entry = resolveNodeScriptEntry(executable)
  let launchExecutable = executable
  let launchArgs = ['acp']
  if (entry) {
    const node = await resolveSessionStartupProduct('node')
    if (!node) throw new Error('Kimi Code 需要 Node.js：无法在部署环境找到 node')
    launchExecutable = node.executable
    launchArgs = [entry, 'acp']
  }
  const proc = spawn(launchExecutable, launchArgs, {
    stdio: ['pipe', 'pipe', 'inherit'],
    // Base on the product-provider-stripped environment so builtin mode cannot
    // inherit host-level provider variables that the merge alone would keep.
    env: { ...stripRuntimeProviderEnv(process.env as Record<string, string>), ...env },
    cwd: workdir,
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
      const error = new Error(`kimi acp exited with code ${code}`)
      spawnErrors.push(error)
      rejectSpawnFailure(error)
    }
  }
  proc.on('error', onSpawnError)
  proc.on('exit', onSpawnExit)

  try {
    // biome-ignore lint/suspicious/noExplicitAny: Node stream and WHATWG stream types differ.
    const stdinWeb = Writable.toWeb(proc.stdin) as any
    // biome-ignore lint/suspicious/noExplicitAny: Node stream and WHATWG stream types differ.
    const stdoutWeb = Readable.toWeb(proc.stdout) as any
    const stream = acp.ndJsonStream(stdinWeb, stdoutWeb)
    let updateHandler: KimiSessionUpdateHandler | null = null

    const conn = new acp.ClientSideConnection(
      () => ({
        sessionUpdate(params) {
          const update = (params as Record<string, unknown>).update as KimiSessionUpdate | undefined
          if (update) updateHandler?.(update)
        },
        requestPermission(params: unknown) {
          const options =
            ((params as Record<string, unknown>).options as Array<Record<string, unknown>>) ?? []
          const allow =
            options.find((option) => option.kind === 'allow_always') ??
            options.find((option) => option.kind === 'allow_once')
          return allow
            ? {
                outcome: {
                  outcome: 'selected' as const,
                  optionId: String(allow.optionId),
                },
              }
            : { outcome: { outcome: 'cancelled' as const } }
        },
      }),
      stream,
    )

    await withKimiTimeout(
      Promise.race([
        conn.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }),
        spawnFailure,
      ]),
      'initialize',
      KIMI_ACP_INITIALIZE_TIMEOUT_MS,
    )
    if (proc.exitCode != null || proc.signalCode != null) {
      throw new Error(
        `kimi acp exited during initialize: code=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? 'null'}`,
      )
    }
    proc.off('error', onSpawnError)
    proc.off('exit', onSpawnExit)
    return {
      conn,
      proc,
      onUpdate(handler) {
        updateHandler = handler
      },
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const spawnDetail = spawnErrors.map((item) => item.message).join('; ')
    const primary = new Error(
      `KimiRuntime: failed to connect: ${detail}${spawnDetail ? `\n  Spawn errors: ${spawnDetail}` : ''}\n  Ensure 'kimi' is installed and available in the login PATH`,
    )
    try {
      await terminateKimiProcess(proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'Kimi ACP connection failed and cleanup failed',
      )
    }
    throw primary
  }
}
