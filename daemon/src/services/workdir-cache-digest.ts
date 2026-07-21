import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { WorkdirCacheEntry } from './workdir-cache-config'
import { resolveEntryPath } from './workdir-cache-config'

type FrameValue = string | Buffer

export type WorkdirCacheManifest = {
  version: 1
  digest: string
  entry: WorkdirCacheEntry
  inputCommands: Array<{ command: string; stdoutSha256: string }>
  inputs: Array<{ path: string; present: boolean; sha256?: string }>
}

function frame(hash: ReturnType<typeof createHash>, name: string, value: FrameValue): void {
  const bytes = typeof value === 'string' ? Buffer.from(value, 'utf8') : value
  hash.update(name)
  hash.update('\0')
  hash.update(String(bytes.length))
  hash.update('\0')
  hash.update(bytes)
  hash.update('\0')
}

const execFileAsync = promisify(execFile)
const INPUT_COMMAND_TIMEOUT_MS = 30_000
const INPUT_COMMAND_MAX_BUFFER = 1024 * 1024

async function runInputCommand(
  sourcePath: string,
  entry: WorkdirCacheEntry,
  command: string,
): Promise<Buffer> {
  const { stdout } = await execFileAsync(
    '/usr/bin/bash',
    ['--noprofile', '--norc', '-euo', 'pipefail', '-c', command, 'beecodeai-workdir-cache-input'],
    {
      cwd: join(sourcePath, entry.cwd),
      env: process.env,
      encoding: 'buffer',
      timeout: INPUT_COMMAND_TIMEOUT_MS,
      maxBuffer: INPUT_COMMAND_MAX_BUFFER,
    },
  )
  return Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
}
export async function computeWorkdirCacheManifest(
  sourcePath: string,
  entry: WorkdirCacheEntry,
): Promise<WorkdirCacheManifest> {
  const inputPaths = [...entry.inputs].sort((a, b) =>
    Buffer.compare(Buffer.from(a), Buffer.from(b)),
  )
  const hash = createHash('sha256')
  frame(hash, 'domain', 'beecodeai-workdir-cache-v1')
  frame(hash, 'schemaVersion', '1')
  frame(hash, 'entry.id', entry.id)
  frame(hash, 'entry.cwd', entry.cwd)
  frame(hash, 'entry.command', entry.command)
  for (const input of inputPaths) frame(hash, 'entry.input', input)
  for (const command of entry.inputCommands) frame(hash, 'entry.inputCommand', command)
  for (const output of entry.outputs) frame(hash, 'entry.output', output)

  const inputCommands: WorkdirCacheManifest['inputCommands'] = []
  for (const command of entry.inputCommands) {
    const stdout = await runInputCommand(sourcePath, entry, command)
    const stdoutHash = createHash('sha256').update(stdout).digest('hex')
    frame(hash, `inputCommand.${command}.stdout`, stdout)
    inputCommands.push({ command, stdoutSha256: stdoutHash })
  }

  const inputs: WorkdirCacheManifest['inputs'] = []
  for (const input of inputPaths) {
    const inputPath = resolveEntryPath(sourcePath, entry, input)
    if (!existsSync(inputPath)) {
      frame(hash, `input.${input}.state`, 'absent')
      inputs.push({ path: input, present: false })
      continue
    }
    const stat = statSync(inputPath)
    if (!stat.isFile()) throw new Error(`workdir-cache input must be a file: ${entry.cwd}/${input}`)
    const bytes = await readFile(inputPath)
    const inputHash = createHash('sha256').update(bytes).digest('hex')
    frame(hash, `input.${input}.state`, 'present')
    frame(hash, `input.${input}.bytes`, bytes)
    inputs.push({ path: input, present: true, sha256: inputHash })
  }

  return { version: 1, digest: hash.digest('hex'), entry, inputCommands, inputs }
}
