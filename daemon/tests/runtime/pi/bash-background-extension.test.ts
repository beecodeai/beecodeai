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
  it('uses settings shellPath / shellCommandPrefix and passes the engine env through', async () => {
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
      'printf \'%s\\n---\\n%s\\n---\\n%s\\n---\\n\' "$PREFIX" "$BEE_AGENT_SHELL" "$2" > "' +
        marker +
        '"',
      'exec /bin/sh "$@"',
      '',
    ].join('\n')
    writeFileSync(shellPath, shellScript)
    chmodSync(shellPath, 0o755)

    // 产品里引擎进程 env 由 withAgentShellPrefix 给出（PREFIX=用户前缀 + BEE_AGENT_SHELL=1），
    // 扩展只透传 SDK 给的 env；保留用户 PREFIX 由兼容层按标记决定（bee-prefix.c 的 keepPrefix），
    // 这里用不同的 PREFIX 值证明扩展自己不改写。
    const corePrefix = join(tempRoot, 'core-prefix')
    const previousUserPrefix = process.env.BEE_TERMUX_USER_PREFIX
    const previousPrefix = process.env.PREFIX
    const previousAgentShell = process.env.BEE_AGENT_SHELL
    process.env.BEE_TERMUX_USER_PREFIX = join(tempRoot, 'user-prefix')
    process.env.PREFIX = corePrefix
    process.env.BEE_AGENT_SHELL = '1'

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

      const [recordedPrefix, recordedMarker, recordedCommand] = readFileSync(marker, 'utf8').split(
        '\n---\n',
      )
      expect(recordedPrefix).toBe(corePrefix)
      expect(recordedMarker).toBe('1')
      expect(recordedCommand).toContain('echo from-prefix')
      expect(recordedCommand).toContain('echo from-command')
    } finally {
      if (previousUserPrefix === undefined) delete process.env.BEE_TERMUX_USER_PREFIX
      else process.env.BEE_TERMUX_USER_PREFIX = previousUserPrefix
      if (previousPrefix === undefined) delete process.env.PREFIX
      else process.env.PREFIX = previousPrefix
      if (previousAgentShell === undefined) delete process.env.BEE_AGENT_SHELL
      else process.env.BEE_AGENT_SHELL = previousAgentShell
    }
  }, 30_000)
})

describe('pi bash background extension command transport', () => {
  it('passes the command in the environment when the shell asks for it', async () => {
    // pi 1.8+ 在 Windows 的 bash.exe 上返回 commandTransport: 'env'，命令走
    // SHELL_COMMAND_ENV_VAR（不是 argv）；Linux 上 getShellConfig 不会返回 env，
    // 这里用最小 SDK 桩把该分支固定下来。
    const extensionPath = materializePiBashBackgroundExtension()!
    const stubDir = join(tempRoot, 'node_modules', '@earendil-works', 'pi-coding-agent')
    mkdirSync(stubDir, { recursive: true })
    writeFileSync(
      join(stubDir, 'package.json'),
      JSON.stringify({
        name: '@earendil-works/pi-coding-agent',
        type: 'module',
        main: 'index.mjs',
      }),
    )
    const shellPath = join(tempRoot, 'env-shell.sh')
    writeFileSync(
      shellPath,
      ['#!/bin/sh', 'printf \'env:%s\\nargv:%s\\n\' "$PI_BASH_COMMAND" "$*"', ''].join('\n'),
    )
    chmodSync(shellPath, 0o755)
    process.env.TEST_ENV_SHELL = shellPath
    writeFileSync(
      join(stubDir, 'index.mjs'),
      [
        "export const SHELL_COMMAND_ENV_VAR = 'PI_BASH_COMMAND'",
        'export function getShellConfig() {',
        "  return { shell: process.env.TEST_ENV_SHELL, args: ['-c'], commandTransport: 'env' }",
        '}',
        'export function createBashToolDefinition(cwd, options) {',
        '  return {',
        "    name: 'bash',",
        "    description: '',",
        "    parameters: { properties: { timeout: { description: '' } } },",
        '    async execute(id, args) {',
        "      let out = ''",
        '      const result = await options.operations.exec(args.command, cwd, {',
        '        onData: (data) => { out += data.toString() },',
        '        env: process.env,',
        '      })',
        "      return { content: [{ type: 'text', text: out.trim() }], structuredContent: { exit_code: result.exitCode } }",
        '    },',
        '  }',
        '}',
        '',
      ].join('\n'),
    )

    type BashDefinition = {
      execute: (
        id: string,
        args: { command: string },
      ) => Promise<{ content: { type: string; text: string }[] }>
    }
    const handlers = new Map<string, () => void>()
    let definition: BashDefinition | undefined
    const pi = {
      getSettings: () => ({}),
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

      const result = await definition!.execute('call-env', { command: 'echo from-env' })
      const text = result.content[0].text
      expect(text).toContain('env:echo from-env')
      // 命令不再进入 argv：spawn 的参数只有 getShellConfig 给的 ['-c']。
      expect(text).toContain('argv:-c')
      expect(text).not.toContain('argv:-c echo from-env')
    } finally {
      delete process.env.TEST_ENV_SHELL
    }
  }, 30_000)
})

describe('pi bash background extension promoted results', () => {
  type ToolTextBlock = { type: string; text: string }
  type ToolResult = {
    content: ToolTextBlock[]
    isError?: boolean
    structuredContent?: {
      output: string
      truncated: boolean
      full_output_path?: string
      exit_code: number
      wall_time_seconds: number
    }
    details?: Record<string, unknown>
  }
  type BashDefinition = {
    name: string
    description: string
    parameters: { properties: Record<string, unknown> }
    execute: (
      toolCallId: string,
      args: { command: string; timeout?: number },
      signal?: AbortSignal,
    ) => Promise<ToolResult>
  }
  type ToolResultHook = (event: {
    type: 'tool_result'
    toolName: string
    toolCallId: string
    input: Record<string, unknown>
    content: ToolTextBlock[]
    structuredContent?: unknown
    isError: boolean
    details?: unknown
  }) => ToolResult | undefined

  /** 用真实 pi SDK 加载物化后的扩展，返回 bash 定义、钩子与关闭入口。 */
  async function loadExtension(options: {
    foregroundWaitSeconds: number
    defaultTimeoutSeconds: number
    maxTimeoutSeconds: number
  }): Promise<{
    definition: BashDefinition
    toolResultHook: ToolResultHook | undefined
    shutdown: () => void
    messages: { content: string; details?: unknown }[]
  }> {
    const piCli = spawnSync('which', ['pi'], { encoding: 'utf8' }).stdout.trim()
    expect(piCli).not.toBe('')
    const piPackageRoot = dirname(dirname(dirname(realpathSync(piCli))))
    mkdirSync(join(tempRoot, 'node_modules', '@earendil-works'), { recursive: true })
    symlinkSync(
      piPackageRoot,
      join(tempRoot, 'node_modules', '@earendil-works', 'pi-coding-agent'),
      'dir',
    )

    const extensionPath = materializePiBashBackgroundExtension(options)!
    const handlers = new Map<string, (...args: never[]) => unknown>()
    const messages: { content: string; details?: unknown }[] = []
    let definition: BashDefinition | undefined
    const pi = {
      getSettings: () => ({}),
      getActiveTools: () => ['bash'],
      on: (event: string, handler: (...args: never[]) => unknown) => {
        handlers.set(event, handler)
      },
      registerTool: (value: BashDefinition) => {
        definition = value
      },
      sendMessage: (message: { content: string; details?: unknown }) => {
        messages.push(message)
      },
    }
    const factory = (
      (await import(pathToFileURL(extensionPath).href)) as {
        default: (pi: typeof pi) => void
      }
    ).default
    factory(pi)
    handlers.get('session_start')?.()
    expect(definition).toBeDefined()
    return {
      definition: definition!,
      toolResultHook: handlers.get('tool_result') as ToolResultHook | undefined,
      shutdown: () => {
        handlers.get('session_shutdown')?.()
      },
      messages,
    }
  }

  /** 模拟 agent-session 的 _afterToolCall：执行后把钩子返回值应用到结果上。 */
  function applyHook(
    hook: ToolResultHook | undefined,
    toolName: string,
    result: ToolResult,
  ): ToolResult {
    if (!hook) return result
    const patched = hook({
      type: 'tool_result',
      toolName,
      toolCallId: 'call',
      input: {},
      content: result.content,
      structuredContent: result.structuredContent,
      isError: result.isError === true,
      details: result.details,
    })
    if (!patched) return result
    return {
      content: patched.content ?? result.content,
      isError: patched.isError ?? result.isError,
      structuredContent: (patched.structuredContent ??
        undefined) as ToolResult['structuredContent'],
      details: (patched.details ?? undefined) as ToolResult['details'],
    }
  }

  it('marks a promoted command as running, not as a failure', async () => {
    const { definition, toolResultHook, shutdown, messages } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 10,
      maxTimeoutSeconds: 20,
    })
    try {
      const raw = await definition.execute('call-promoted', {
        command: 'sleep 3; echo done',
        timeout: 10,
      })
      // pi 侧：哨兵 -1 让结构化结果不撒谎，但 pi 会因此追加状态行并标成错误。
      expect(raw.structuredContent?.exit_code).toBe(-1)
      expect(raw.isError).toBe(true)
      expect(raw.content.map((block) => block.text).join('')).toContain(
        'Command exited with code -1',
      )
      expect(raw.content.map((block) => block.text).join('')).toContain(
        'exit code will be available when it ends.',
      )

      // 钩子侧：撤掉"失败"呈现，结构化结果与 codemode 仍拿到 -1。
      const patched = applyHook(toolResultHook, 'bash', raw)
      expect(patched.isError).toBe(false)
      const text = patched.content.map((block) => block.text).join('')
      expect(text).toContain('[not finished] Moved to background after 1s')
      expect(text).toContain('exit code will be available when it ends.')
      expect(text).not.toContain('Command exited with code')
      expect(text).not.toContain('exit code is not final')
      expect(patched.structuredContent?.exit_code).toBe(-1)
      expect(patched.details?.bashStatus).toBe('running')

      // 结束通知带结构化 details，供 daemon 投影成系统消息。
      await vi.waitFor(
        () => {
          expect(messages.some((message) => message.content.includes('finished: exit 0'))).toBe(
            true,
          )
        },
        { timeout: 8_000 },
      )
      const finished = messages.find((message) => message.content.includes('finished: exit 0'))
      expect(finished?.details).toMatchObject({
        kind: 'bash_background_finished',
        status: 'finished',
        exitCode: 0,
        command: 'sleep 3; echo done',
      })
    } finally {
      shutdown()
    }
  }, 30_000)

  it('leaves a command that finished in the foreground untouched', async () => {
    const { definition, toolResultHook, shutdown } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 5,
      maxTimeoutSeconds: 10,
    })
    try {
      const raw = await definition.execute('call-fast', { command: 'echo hi' })
      expect(raw.structuredContent?.exit_code).toBe(0)
      expect(raw.isError).toBeUndefined()
      expect(applyHook(toolResultHook, 'bash', raw)).toBe(raw)
    } finally {
      shutdown()
    }
  }, 30_000)

  it('does not rewrite results of the real read/grep tools when they read this source', async () => {
    const piCli = spawnSync('which', ['pi'], { encoding: 'utf8' }).stdout.trim()
    const piPackageRoot = dirname(dirname(dirname(realpathSync(piCli))))
    const { toolResultHook, shutdown } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 5,
      maxTimeoutSeconds: 10,
    })
    try {
      const sdk = (await import(pathToFileURL(join(piPackageRoot, 'dist/index.js')).href)) as {
        createReadToolDefinition: (
          cwd: string,
          options?: Record<string, unknown>,
        ) => { execute: (id: string, args: Record<string, unknown>) => Promise<ToolResult> }
        createGrepToolDefinition: (
          cwd: string,
          options?: Record<string, unknown>,
        ) => { execute: (id: string, args: Record<string, unknown>) => Promise<ToolResult> }
      }
      const cwd = join(process.cwd(), '..')
      const javaScriptRuntimeRoot = join(process.cwd(), 'src', 'runtime', 'pi')

      // 真跑 read：读扩展源码本身，源码里就写着那句 promoted 文案。
      const readTool = sdk.createReadToolDefinition(javaScriptRuntimeRoot)
      const readResult = await readTool.execute('read-1', {
        path: 'bash-background-extension.ts',
      })
      expect(readResult.content.map((block) => block.text).join('')).toContain(
        'Moved to background after',
      )
      expect(applyHook(toolResultHook, 'read', readResult)).toBe(readResult)

      // 真跑 grep：在 daemon/src 里搜这句话。
      const grepTool = sdk.createGrepToolDefinition(cwd)
      const grepResult = await grepTool.execute('grep-1', {
        pattern: 'Moved to background',
        path: join(cwd, 'daemon', 'src'),
      })
      expect(grepResult.content.map((block) => block.text).join('')).toContain(
        'bash-background-extension.ts',
      )
      expect(applyHook(toolResultHook, 'grep', grepResult)).toBe(grepResult)
    } finally {
      shutdown()
    }
  }, 60_000)

  it('does not rewrite read or grep results that mention the promoted marker', async () => {
    const { toolResultHook, shutdown } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 5,
      maxTimeoutSeconds: 10,
    })
    try {
      // 这段文本就写在扩展源码里：read / grep 到它时，不能被误判成"后台运行中"。
      const sourceSnippet =
        '[not finished] Moved to background after 120s; exit code will be available when it ends.'
      const readResult: ToolResult = {
        content: [{ type: 'text', text: sourceSnippet }],
        isError: false,
      }
      expect(applyHook(toolResultHook, 'read', readResult)).toBe(readResult)
      const grepResult: ToolResult = {
        content: [
          {
            type: 'text',
            text: 'daemon/src/runtime/pi/bash-background-extension.ts:1:' + sourceSnippet,
          },
        ],
        isError: true,
      }
      expect(applyHook(toolResultHook, 'grep', grepResult)).toBe(grepResult)
    } finally {
      shutdown()
    }
  }, 30_000)

  it('reports the promoted exit code to a codemode script', async () => {
    const piCli = spawnSync('which', ['pi'], { encoding: 'utf8' }).stdout.trim()
    const piPackageRoot = dirname(dirname(dirname(realpathSync(piCli))))
    const { definition, toolResultHook, shutdown } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 10,
      maxTimeoutSeconds: 20,
    })
    try {
      const sdk = (await import(pathToFileURL(join(piPackageRoot, 'dist/index.js')).href)) as {
        createCodemodeExtension: (options: { models?: boolean }) => (pi: {
          getSettings: () => Record<string, unknown>
          getAllTools: () => unknown[]
          getPendingNamespaces: () => unknown[]
          on: (event: string, handler: () => void) => void
          appendEntry: (type: string, data: unknown) => void
          registerTool: (tool: {
            execute: (
              toolCallId: string,
              input: { code: string },
              signal: AbortSignal | undefined,
              onUpdate: undefined,
              ctx: {
                tools: unknown[]
                executeTool: (
                  name: string,
                  args: unknown,
                  options: { signal?: AbortSignal },
                ) => Promise<{
                  toolCall: { id: string; name: string }
                  result: ToolResult
                  isError: boolean
                }>
                sessionManager: { getBranch: () => unknown[] }
              },
            ) => Promise<ToolResult>
          }) => void
        }) => void
      }
      let codemode: { execute: (...args: never[]) => Promise<ToolResult> } | undefined
      sdk.createCodemodeExtension({ models: false })({
        getSettings: () => ({}),
        getAllTools: () => [definition],
        getPendingNamespaces: () => [],
        on: () => undefined,
        appendEntry: () => undefined,
        registerTool: (tool) => {
          codemode = tool as unknown as { execute: (...args: never[]) => Promise<ToolResult> }
        },
      })
      expect(codemode).toBeDefined()

      const result = await (
        codemode!.execute as unknown as (
          toolCallId: string,
          input: { code: string },
          signal: AbortSignal | undefined,
          onUpdate: undefined,
          ctx: unknown,
        ) => Promise<ToolResult>
      )(
        'codemode-1',
        {
          code: 'const r = await tools.bash({ command: "sleep 3; echo done", timeout: 10 }); return { exit_code: r.exit_code };',
        },
        undefined,
        undefined,
        {
          tools: [definition],
          executeTool: async (name: string, args: unknown, options: { signal?: AbortSignal }) => {
            const nested = await definition.execute(
              'call-codemode',
              args as { command: string },
              options.signal,
            )
            // 与 agent-session 一致：嵌套调用同样经过 tool_result 钩子。
            const patched = applyHook(toolResultHook, name, nested)
            return {
              toolCall: { id: 'call-codemode', name },
              result: patched,
              isError: patched.isError === true,
            }
          },
          sessionManager: { getBranch: () => [] },
        },
      )
      expect(result.isError).not.toBe(true)
      expect(result.content.map((block) => block.text).join('')).toContain('"exit_code":-1')
    } finally {
      shutdown()
    }
  }, 30_000)

  it('kills a command whose timeout is shorter than the foreground wait', async () => {
    const { definition, shutdown } = await loadExtension({
      foregroundWaitSeconds: 2,
      defaultTimeoutSeconds: 5,
      maxTimeoutSeconds: 10,
    })
    try {
      await expect(
        definition.execute('call-timeout', { command: 'sleep 30', timeout: 1 }),
      ).rejects.toThrow('Command timed out after 1 seconds')
    } finally {
      shutdown()
    }
  }, 30_000)

  it('kills a promoted job when the session shuts down', async () => {
    const { definition, shutdown, messages } = await loadExtension({
      foregroundWaitSeconds: 1,
      defaultTimeoutSeconds: 60,
      maxTimeoutSeconds: 120,
    })
    const result = await definition.execute('call-shutdown', {
      command: 'while true; do echo tick; sleep 0.1; done',
      timeout: 60,
    })
    const text = result.content.map((block) => block.text).join('')
    const outputPath = /Output: (\S+)/.exec(text)?.[1]
    expect(outputPath).toBeTruthy()
    const pid = Number(readFileSync(outputPath + '.pid', 'utf8'))
    expect(Number.isInteger(pid)).toBe(true)
    expect(() => process.kill(pid, 0)).not.toThrow()

    shutdown()

    await vi.waitFor(
      () => {
        expect(() => process.kill(pid, 0)).toThrow()
      },
      { timeout: 5_000 },
    )
    await vi.waitFor(
      () => {
        expect(readFileSync(outputPath + '.exit', 'utf8')).toBe('143')
      },
      { timeout: 5_000 },
    )
    expect(messages.filter((message) => message.content.includes('Background bash job'))).toEqual(
      [],
    )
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
