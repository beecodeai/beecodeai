import { spawn } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../env-config'
import { getLoginEnvironment } from './login-shell'
import { sessionStoresRoot } from './task-paths'
import type { CcusageSource, UsageCommandRunner } from './usage-report'

const DEFAULT_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

export const CCUSAGE_VERSION = 'external'
/** 由外部 ccusage 采集的来源，按 Runtime 类型 id 命名；deepseekharness 走 native collector。 */
export const CCUSAGE_SOURCES = [
  'claude',
  'codex',
  'opencode',
  'goose',
  'pi',
  'qwencode',
  'kimicode',
] as const

/** runtimeType → ccusage 子命令名；外部 CLI 细节只允许留在本适配层。 */
const CCUSAGE_COMMAND: Record<CcusageSource, string> = {
  claude: 'claude',
  codex: 'codex',
  opencode: 'opencode',
  goose: 'goose',
  pi: 'pi',
  qwencode: 'qwen',
  kimicode: 'kimi',
}

type ExecuteCommand = (command: string, args: string[], timeoutMs: number) => Promise<string>

interface CcusageRunnerOptions {
  execute?: ExecuteCommand
  timeoutMs?: number
  spawnCommand?: SpawnCommand
  getEnvironment?: (cwd: string) => Promise<Readonly<Record<string, string>>>
  /** pi 会话根目录；默认产品 session-stores + 用户自己的 ~/.pi/agent/sessions。测试注入用。 */
  piPaths?: readonly string[]
}

interface SpawnedCommand {
  stdout: NodeJS.ReadableStream
  stderr: NodeJS.ReadableStream
  kill(signal?: NodeJS.Signals): boolean
  on(event: 'error', listener: (error: Error) => void): unknown
  on(
    event: 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): unknown
}

type SpawnCommand = (
  command: string,
  args: string[],
  options: {
    cwd: string
    env: NodeJS.ProcessEnv
    shell: false
    stdio: ['ignore', 'pipe', 'pipe']
  },
) => SpawnedCommand

export class CcusageUnavailableError extends Error {
  constructor(message = 'ccusage is unavailable') {
    super(message)
    this.name = 'CcusageUnavailableError'
  }
}

export function createCcusageRunner(options: CcusageRunnerOptions = {}): UsageCommandRunner {
  const execute =
    options.execute ??
    ((command, args, commandTimeoutMs) =>
      executeCommand(
        command,
        args,
        commandTimeoutMs,
        options.spawnCommand ?? (spawn as SpawnCommand),
        options.getEnvironment ?? getLoginEnvironment,
      ))
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return async (source, report, range) => {
    const until =
      source === 'claude' && report === 'session' ? nextCalendarDay(range.until) : range.until
    const args = [
      CCUSAGE_COMMAND[source],
      report,
      '--since',
      range.since,
      '--until',
      until,
      '--timezone',
      range.timezone,
      '--offline',
      '--no-cost',
      '--json',
    ]
    if (source === 'pi') {
      // 产品 pi 会话写在 session-stores/<taskId>/pi 下，不在 ccusage 默认的 ~/.pi/agent/sessions。
      // 同时保留用户自己直接跑 pi 的会话，避免修完产品会话后把原来能统计到的数据丢掉。
      args.push('--pi-path', (options.piPaths ?? defaultPiPaths()).join(','))
    }
    const output = await execute('ccusage', args, timeoutMs)
    try {
      return JSON.parse(output) as unknown
    } catch (error) {
      throw new Error(`ccusage ${source} ${report} returned invalid JSON`, { cause: error })
    }
  }
}

/** pi 会话根：产品全部任务的 session-stores + 用户自己的 ~/.pi/agent/sessions。 */
function defaultPiPaths(): string[] {
  return [sessionStoresRoot(), join(homedir(), '.pi', 'agent', 'sessions')]
}

function nextCalendarDay(date: string): string {
  const value = new Date(`${date}T00:00:00.000Z`)
  value.setUTCDate(value.getUTCDate() + 1)
  return value.toISOString().slice(0, 10)
}

function executeCommand(
  command: string,
  args: string[],
  timeoutMs: number,
  spawnCommand: SpawnCommand,
  getEnvironment: (cwd: string) => Promise<Readonly<Record<string, string>>>,
): Promise<string> {
  const cwd = getBeecodeaiDir()
  return getEnvironment(cwd).then(
    (env) =>
      new Promise((resolve, reject) => {
        const child = spawnCommand(command, args, {
          cwd,
          env,
          shell: false,
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        const stdout: Buffer[] = []
        const stderr: Buffer[] = []
        let stdoutBytes = 0
        let settled = false

        const finish = (callback: () => void) => {
          if (settled) return
          settled = true
          clearTimeout(timeout)
          callback()
        }

        const timeout = setTimeout(() => {
          child.kill('SIGTERM')
          finish(() => reject(new Error(`ccusage timed out after ${timeoutMs}ms`)))
        }, timeoutMs)

        child.stdout.on('data', (chunk: Buffer) => {
          stdoutBytes += chunk.length
          if (stdoutBytes > MAX_OUTPUT_BYTES) {
            child.kill('SIGTERM')
            finish(() => reject(new Error('ccusage output exceeded 32 MiB')))
            return
          }
          stdout.push(chunk)
        })
        child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk))
        child.on('error', (error) =>
          finish(() => {
            if (isMissingExecutableError(error)) {
              reject(new CcusageUnavailableError(error.message))
              return
            }
            reject(error)
          }),
        )
        child.on('close', (code, signal) => {
          finish(() => {
            if (code === 0) {
              resolve(Buffer.concat(stdout).toString('utf8'))
              return
            }
            const detail = Buffer.concat(stderr).toString('utf8').trim()
            if (code === 127) {
              reject(new CcusageUnavailableError(detail || 'ccusage is not installed'))
              return
            }
            reject(
              new Error(
                `ccusage exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ''}`,
              ),
            )
          })
        })
      }),
  )
}

function isMissingExecutableError(error: Error): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}
