import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  materializePiBashBackgroundExtension,
  PI_BASH_BACKGROUND_DEFAULT_TIMEOUT_SECONDS,
  PI_BASH_BACKGROUND_MAX_TIMEOUT_SECONDS,
  renderPiBashBackgroundExtension,
} from '../../../src/runtime/pi/bash-background-extension'

let tempRoot: string
let previousDir: string | undefined

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), 'pi-bash-background-'))
  previousDir = process.env.BEECODEAI_DIR
  process.env.BEECODEAI_DIR = tempRoot
})

afterEach(() => {
  if (previousDir === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDir
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('pi bash background extension source', () => {
  it('renders the production thresholds and the model-visible copy', () => {
    const source = renderPiBashBackgroundExtension()

    expect(source).toContain('const FOREGROUND_WAIT_SECONDS = 120')
    expect(source).toContain(
      'const DEFAULT_TIMEOUT_SECONDS = ' + PI_BASH_BACKGROUND_DEFAULT_TIMEOUT_SECONDS,
    )
    expect(source).toContain(
      'const MAX_TIMEOUT_SECONDS = ' + PI_BASH_BACKGROUND_MAX_TIMEOUT_SECONDS,
    )
    expect(source).toContain('Long-running commands continue in the background.')
    expect(source).toContain('A notification will be posted when it ends.')
    expect(source).toContain('Background bash job killed: reached the ')
    expect(source).toContain('Background bash job finished: exit 0.')
    expect(source).toContain('Background bash job exited: exit ')
    expect(source).toContain("typeof createBashToolDefinition !== 'function'")
  })

  it('renders shorter thresholds for verification runs', () => {
    const source = renderPiBashBackgroundExtension({
      foregroundWaitSeconds: 5,
      defaultTimeoutSeconds: 10,
      maxTimeoutSeconds: 20,
    })

    expect(source).toContain('const FOREGROUND_WAIT_SECONDS = 5')
    expect(source).toContain('const DEFAULT_TIMEOUT_SECONDS = 10')
    expect(source).toContain('const MAX_TIMEOUT_SECONDS = 20')
  })

  it('rejects thresholds that invert the foreground wait or the cap', () => {
    expect(() =>
      renderPiBashBackgroundExtension({
        foregroundWaitSeconds: 30,
        defaultTimeoutSeconds: 10,
      }),
    ).toThrow('foreground <= default <= max')
  })

  it('materializes the extension atomically into the data root', () => {
    const extensionPath = materializePiBashBackgroundExtension()

    expect(extensionPath).toBe(
      join(tempRoot, 'runtime', 'pi', 'bash-background', 'pi-bash-background.mjs'),
    )
    expect(readFileSync(extensionPath!, 'utf8')).toBe(renderPiBashBackgroundExtension())
    expect(statSync(extensionPath!).mode & 0o777).toBe(0o600)
  })

  it('returns undefined and warns when the data root cannot be created', () => {
    const blocker = join(tempRoot, 'blocked')
    writeFileSync(blocker, 'not a directory')
    process.env.BEECODEAI_DIR = blocker
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    expect(materializePiBashBackgroundExtension()).toBeUndefined()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('cannot materialize'))
    warn.mockRestore()
  })

  it('passes node --check and is loaded by the real pi', () => {
    const piVersion = spawnSync('pi', ['--version'], { encoding: 'utf8' })
    expect(piVersion.error).toBeUndefined()
    expect(piVersion.status).toBe(0)
    expect(isAtLeast(piVersion.stdout, '1.5.1')).toBe(true)

    const extensionPath = materializePiBashBackgroundExtension()!
    const syntax = spawnSync(process.execPath, ['--check', extensionPath], { encoding: 'utf8' })
    expect(syntax.status).toBe(0)

    const loaded = spawnSync('pi', ['-ne', '-e', extensionPath, '--mode', 'rpc'], {
      encoding: 'utf8',
      input: '',
      timeout: 30_000,
      cwd: tempRoot,
    })
    expect(loaded.status).toBe(0)
    expect(loaded.stderr).not.toContain('Failed to load extension')
  }, 30_000)

  it('makes pi exit non-zero when the extension file is broken', () => {
    const brokenPath = join(tempRoot, 'broken.mjs')
    writeFileSync(brokenPath, 'export default function ( {')

    const result = spawnSync('pi', ['-ne', '-e', brokenPath, '--mode', 'rpc'], {
      encoding: 'utf8',
      input: '',
      timeout: 30_000,
      cwd: tempRoot,
    })

    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('Failed to load extension')
  }, 30_000)
})

describe('pi bash background extension shell configuration', () => {
  it('uses settings shellPath / shellCommandPrefix and keeps the Android user PREFIX', async () => {
    const piCli = spawnSync('which', ['pi'], { encoding: 'utf8' }).stdout.trim()
    expect(piCli).not.toBe('')
    const piPackageRoot = dirname(dirname(dirname(realpathSync(piCli))))
    mkdirSync(join(tempRoot, 'node_modules', '@earendil-works'), { recursive: true })
    symlinkSync(
      piPackageRoot,
      join(tempRoot, 'node_modules', '@earendil-works', 'pi-coding-agent'),
      'dir',
    )

    const extensionPath = materializePiBashBackgroundExtension()!
    const marker = join(tempRoot, 'shell-marker.txt')
    const shellPath = join(tempRoot, 'fake-shell.sh')
    const shellScript = [
      '#!/bin/sh',
      'printf \'%s\\n---\\n\' "$PREFIX" "$2" > "' + marker + '"',
      'exec /bin/sh "$@"',
      '',
    ].join('\n')
    writeFileSync(shellPath, shellScript)
    chmodSync(shellPath, 0o755)

    const userPrefix = join(tempRoot, 'user-prefix')
    const previousUserPrefix = process.env.BEE_TERMUX_USER_PREFIX
    process.env.BEE_TERMUX_USER_PREFIX = userPrefix

    type BashDefinition = {
      execute: (
        id: string,
        args: { command: string },
      ) => Promise<{ content: { type: string; text: string }[] }>
    }
    const handlers = new Map<string, () => void>()
    let definition: BashDefinition | undefined
    const pi = {
      getSettings: () => ({ shellPath, shellCommandPrefix: 'echo from-prefix' }),
      getActiveTools: () => ['bash'],
      on: (event: string, handler: () => void) => {
        handlers.set(event, handler)
      },
      registerTool: (value: BashDefinition) => {
        definition = value
      },
      sendMessage: () => undefined,
    }
    try {
      const factory = (await import(pathToFileURL(extensionPath).href)).default
      factory(pi)
      handlers.get('session_start')?.()
      expect(definition).toBeDefined()

      const result = await definition!.execute('call-1', { command: 'echo from-command' })
      expect(result.content[0].text).toContain('from-prefix')
      expect(result.content[0].text).toContain('from-command')

      const [recordedPrefix, recordedCommand] = readFileSync(marker, 'utf8').split('\n---\n')
      expect(recordedPrefix).toBe(userPrefix)
      expect(recordedCommand).toContain('echo from-prefix')
      expect(recordedCommand).toContain('echo from-command')
    } finally {
      if (previousUserPrefix === undefined) delete process.env.BEE_TERMUX_USER_PREFIX
      else process.env.BEE_TERMUX_USER_PREFIX = previousUserPrefix
    }
  }, 30_000)
})

function isAtLeast(version: string, minimum: string): boolean {
  const current = parseVersion(version)
  const target = parseVersion(minimum)
  if (!current || !target) return false
  for (let index = 0; index < 3; index += 1) {
    if (current[index] !== target[index]) return current[index] > target[index]
  }
  return true
}

function parseVersion(value: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(value)
  if (!match) return undefined
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}
