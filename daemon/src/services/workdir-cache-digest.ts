import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runLoginShellCommand } from './login-shell'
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

const INPUT_COMMAND_TIMEOUT_MS = 30_000
const INPUT_COMMAND_MAX_BUFFER = 1024 * 1024

async function runInputCommand(
  sourcePath: string,
  entry: WorkdirCacheEntry,
  command: string,
  environment?: Readonly<Record<string, string>>,
): Promise<Buffer> {
  const stdout = await runLoginShellCommand({
    cwd: join(sourcePath, entry.cwd),
    command,
    timeoutMs: INPUT_COMMAND_TIMEOUT_MS,
    maxOutputBytes: INPUT_COMMAND_MAX_BUFFER,
    captureStdout: true,
    resolvedEnv: environment,
    label: 'beecodeai-workdir-cache-input',
  })
  if (stdout.toString('utf8').trim().length === 0) {
    throw new Error(`inputCommand produced empty stdout: ${command}`)
  }
  return stdout
}
export async function computeWorkdirCacheManifest(
  sourcePath: string,
  entry: WorkdirCacheEntry,
  environment?: Readonly<Record<string, string>>,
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
    const stdout = await runInputCommand(sourcePath, entry, command, environment)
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
