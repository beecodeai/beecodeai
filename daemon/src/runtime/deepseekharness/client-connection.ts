import type { ChildProcess } from 'node:child_process'
import { spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { Readable, Writable } from 'node:stream'
import * as acp from '@agentclientprotocol/sdk'
import {
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessInitializeTimeout,
} from './process-cleanup'

export type DeepSeekHarnessSessionUpdate = Record<string, unknown>
export type DeepSeekHarnessSessionUpdateHandler = (update: DeepSeekHarnessSessionUpdate) => void

export interface DeepSeekHarnessConnection {
  conn: acp.ClientSideConnection
  proc: ChildProcess
  onUpdate(handler: DeepSeekHarnessSessionUpdateHandler): void
  takePermissionFailure(): Error | undefined
}

export function buildDeepSeekHarnessSpawnOptions(options: {
  env: Readonly<Record<string, string>>
  workdir: string
  executable: string
  nodeExecutable: string
  patchPath: string
  apiKey: string
}): {
  executable: string
  args: string[]
  cwd: string
  env: Record<string, string>
} {
  const extension = win32.extname(options.executable).toLowerCase()
  const isWindowsNpmShim = extension === '.cmd' || extension === '.bat'
  const args = ['--profile', 'acp', '--patch', options.patchPath]
  return {
    executable: isWindowsNpmShim ? options.nodeExecutable : options.executable,
    args: isWindowsNpmShim
      ? [
          win32.join(
            win32.dirname(options.executable),
            'node_modules',
            '@deepseek-ai',
            'dsh',
            'lib',
            'bin.js',
          ),
          ...args,
        ]
      : args,
    cwd: options.workdir,
    env: {
      ...options.env,
      DSH_BEECODEAI_API_KEY: options.apiKey,
      DSH_TELEMETRY_DISABLED: '1',
    },
  }
}

export async function createDeepSeekHarnessConnection(options: {
  env: Readonly<Record<string, string>>
  workdir: string
  executable: string
  nodeExecutable: string
  patchPath: string
  apiKey: string
}): Promise<DeepSeekHarnessConnection> {
  const spawnOptions = buildDeepSeekHarnessSpawnOptions(options)
  const proc = spawn(spawnOptions.executable, spawnOptions.args, {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: spawnOptions.env,
    cwd: spawnOptions.cwd,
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
      const error = new Error(`dsh ACP exited with code ${code}`)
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
    let updateHandler: DeepSeekHarnessSessionUpdateHandler | null = null
    let permissionFailure: Error | undefined
    const conn = new acp.ClientSideConnection(
      () => ({
        sessionUpdate(params) {
          const update = (params as Record<string, unknown>).update as
            | DeepSeekHarnessSessionUpdate
            | undefined
          if (update) updateHandler?.(update)
        },
        requestPermission() {
          permissionFailure = new Error(
            'DeepSeek Harness requested permission despite BeeCodeAI approval policy',
          )
          return { outcome: { outcome: 'cancelled' as const } }
        },
      }),
      stream,
    )
    const initialized = await withDeepSeekHarnessInitializeTimeout(
      Promise.race([
        conn.initialize({ protocolVersion: acp.PROTOCOL_VERSION, clientCapabilities: {} }),
        spawnFailure,
      ]),
    )
    const capabilities = initialized.agentCapabilities?.sessionCapabilities
    if (!capabilities?.resume || !capabilities.close) {
      throw new Error('DeepSeek Harness ACP does not advertise session resume and close')
    }
    if (proc.exitCode != null || proc.signalCode != null) {
      throw new Error(
        `dsh ACP exited during initialize: code=${proc.exitCode ?? 'null'} signal=${proc.signalCode ?? 'null'}`,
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
      takePermissionFailure() {
        const failure = permissionFailure
        permissionFailure = undefined
        return failure
      },
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    const spawnDetail = spawnErrors.map((item) => item.message).join('; ')
    const primary = new Error(
      `DeepSeek Harness Runtime failed to connect: ${detail}${spawnDetail ? `; ${spawnDetail}` : ''}`,
    )
    try {
      await terminateDeepSeekHarnessProcess(proc)
    } catch (cleanupError) {
      throw new AggregateError(
        [primary, cleanupError],
        'DeepSeek Harness ACP connection failed and cleanup failed',
      )
    }
    throw primary
  }
}
