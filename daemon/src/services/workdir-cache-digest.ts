import { createHash } from 'node:crypto'
import { existsSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { arch, platform } from 'node:os'
import { BIN_DIR, execFileAsync } from './exec-utils'
import type { WorkdirCacheEntry } from './workdir-cache-config'
import { resolveEntryPath } from './workdir-cache-config'

type FrameValue = string | Buffer

export type WorkdirCacheManifest = {
  version: 1
  digest: string
  entry: WorkdirCacheEntry
  runtime: {
    node: string
    npm: string
    platform: string
    arch: string
  }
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

async function getNpmVersion(): Promise<string> {
  const { stdout } = await execFileAsync('npm', ['--version'], {
    env: {
      HOME: process.env.HOME ?? '',
      PATH: `${BIN_DIR}:${process.env.PATH ?? ''}`,
      npm_config_userconfig: '/dev/null',
    },
    timeout: 30_000,
  })
  return stdout.trim()
}

export async function computeWorkdirCacheManifest(
  sourcePath: string,
  entry: WorkdirCacheEntry,
): Promise<WorkdirCacheManifest> {
  const npm = await getNpmVersion()
  const runtime = {
    node: process.version,
    npm,
    platform: platform(),
    arch: arch(),
  }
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
  for (const output of entry.outputs) frame(hash, 'entry.output', output)
  frame(hash, 'runtime.node', runtime.node)
  frame(hash, 'runtime.npm', runtime.npm)
  frame(hash, 'runtime.platform', runtime.platform)
  frame(hash, 'runtime.arch', runtime.arch)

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

  return { version: 1, digest: hash.digest('hex'), entry, runtime, inputs }
}
