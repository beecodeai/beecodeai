import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import type { UsageCommandRunner } from './usage-report'

const DEFAULT_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

export const CCUSAGE_VERSION = '20.0.19'
const require = createRequire(import.meta.url)

type ExecuteCommand = (command: string, args: string[], timeoutMs: number) => Promise<string>

interface CcusageRunnerOptions {
  cliPath?: string
  execute?: ExecuteCommand
  timeoutMs?: number
}

export function createCcusageRunner(options: CcusageRunnerOptions = {}): UsageCommandRunner {
  const cliPath = options.cliPath ?? resolveCcusageCliPath()
  const execute = options.execute ?? executeCommand
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS

  return async (source, report, range) => {
    const args = [
      cliPath,
      source,
      report,
      '--since',
      range.since,
      '--until',
      range.until,
      '--timezone',
      range.timezone,
      '--offline',
      '--no-cost',
      '--json',
    ]
    const output = await execute(process.execPath, args, timeoutMs)
    try {
      return JSON.parse(output) as unknown
    } catch (error) {
      throw new Error(`ccusage ${source} ${report} returned invalid JSON`, { cause: error })
    }
  }
}

export function resolveCcusageCliPath(): string {
  return join(dirname(require.resolve('ccusage/package.json')), 'src', 'cli.js')
}

function executeCommand(command: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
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
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code, signal) => {
      finish(() => {
        if (code === 0) {
          resolve(Buffer.concat(stdout).toString('utf8'))
          return
        }
        const detail = Buffer.concat(stderr).toString('utf8').trim()
        reject(
          new Error(
            `ccusage exited with ${signal ? `signal ${signal}` : `code ${code}`}${detail ? `: ${detail}` : ''}`,
          ),
        )
      })
    })
  })
}
