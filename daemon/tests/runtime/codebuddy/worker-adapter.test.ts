import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  RuntimeWorkerResumeInvalidError,
  type WorkerStartConfig,
} from '../../../src/runtime/worker/worker-protocol'

const { mockCreateSession, mockResumeSession } = vi.hoisted(() => ({
  mockCreateSession: vi.fn(),
  mockResumeSession: vi.fn(),
}))

vi.mock('@tencent-ai/agent-sdk', () => ({
  unstable_v2_createSession: mockCreateSession,
  unstable_v2_resumeSession: mockResumeSession,
}))

import { createCodeBuddyWorkerSession } from '../../../src/runtime/codebuddy/worker-adapter'

const sessionRoot = `${process.cwd()}/tmp/codebuddy-test`
const defaultWorkdir = `${sessionRoot}/workspace/a`
const engineNode = '/usr/local/bin/node'
const runtimeEntry = `${sessionRoot}/lib/node_modules/@tencent-ai/codebuddy-code/bin/codebuddy`
const runtimeExecutable = `${sessionRoot}/bin/codebuddy`
const config: WorkerStartConfig = {
  runtimeType: 'codebuddy',
  sessionId: 138811,
  taskId: 1019,
  agentId: 529838,
  workdir: defaultWorkdir,
  messageStorePath: '/messages/a.sqlite',
  wrappersDir: '/sessions/task-a/wrappers',
  cliBinDir: '/managed/bin',
  runtimeExecutable,
  runtimeNodeExecutable: engineNode,
  codebuddyIdentityEnv: {
    HOME: `${sessionRoot}/home`,
    CODEBUDDY_CONFIG_DIR: `${sessionRoot}/config`,
    CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
    CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
    CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
    ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
  },
  runtimeEnv: {
    PATH: '/managed/bin',
    HOME: '/wrong/workdir/home',
    CODEBUDDY_CONFIG_DIR: '/wrong/workdir/config',
    CODEBUDDY_INTERNET_ENVIRONMENT: 'ioa',
    CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-ioa',
    CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'ioa',
    ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'enterprise',
  },
  providerEnv: {
    CODEBUDDY_API_KEY: 'key-a',
    CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    CODEBUDDY_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
}

function sessionStub(options: { connectError?: Error } = {}) {
  return {
    connect: options.connectError
      ? vi.fn().mockRejectedValue(options.connectError)
      : vi.fn().mockResolvedValue(undefined),
    send: vi.fn().mockResolvedValue(undefined),
    stream: vi.fn(async function* () {
      yield { type: 'result', subtype: 'success', result: 'ok', is_error: false }
    }),
    interrupt: vi.fn().mockResolvedValue(undefined),
    close: vi.fn(),
  }
}

function persistTranscript(runtimeSessionId: string): void {
  const compressedWorkdir = defaultWorkdir.replace(/[/\\:]/g, '-').replace(/^-+|-+$/g, '')
  const projectDir = `${sessionRoot}/config/projects/${compressedWorkdir}`
  mkdirSync(projectDir, { recursive: true })
  writeFileSync(`${projectDir}/${runtimeSessionId}.jsonl`, '{}\n')
}

describe('createCodeBuddyWorkerSession', () => {
  let previousDataDir: string | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    mockCreateSession.mockImplementation(() => sessionStub())
    mockResumeSession.mockImplementation(() => sessionStub())
    mkdirSync(defaultWorkdir, { recursive: true })
    mkdirSync(`${sessionRoot}/lib/node_modules/@tencent-ai/codebuddy-code/bin`, { recursive: true })
    writeFileSync(runtimeEntry, '#!/usr/bin/env node\n')
    mkdirSync(`${sessionRoot}/bin`, { recursive: true })
    symlinkSync(runtimeEntry, runtimeExecutable)
    previousDataDir = process.env.BEECODEAI_DIR
    process.env.BEECODEAI_DIR = `${sessionRoot}/data`
  })
  afterEach(() => {
    if (previousDataDir === undefined) delete process.env.BEECODEAI_DIR
    else process.env.BEECODEAI_DIR = previousDataDir
    rmSync(sessionRoot, { recursive: true, force: true })
  })

  it('requires the Daemon-resolved executable instead of discovering it in the Worker', async () => {
    await expect(
      createCodeBuddyWorkerSession({ ...config, runtimeExecutable: undefined }),
    ).rejects.toThrow('CodeBuddy Worker start config is missing runtimeExecutable')
  })

  it('requires the Daemon-resolved CodeBuddy identity environment', async () => {
    await expect(
      createCodeBuddyWorkerSession({
        ...config,
        codebuddyIdentityEnv: undefined,
      }),
    ).rejects.toThrow('CodeBuddy Worker start config is missing codebuddyIdentityEnv')
  })

  it('closes a partially started native session when preconnect fails', async () => {
    const nativeSession = sessionStub({ connectError: new Error('connect failed') })
    mockCreateSession.mockReturnValueOnce(nativeSession)

    await expect(createCodeBuddyWorkerSession(config)).rejects.toThrow('connect failed')

    expect(nativeSession.close).toHaveBeenCalledOnce()
  })

  it('runs the official Windows npm package through Node', async () => {
    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeExecutable: 'C:\\Users\\tester\\AppData\\Roaming\\npm\\codebuddy.cmd',
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'windows hello' })

    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        executable: engineNode,
        pathToCodebuddyCode:
          'C:\\Users\\tester\\AppData\\Roaming\\npm\\node_modules\\@tencent-ai\\codebuddy-code\\bin\\codebuddy',
      }),
    )
    await session.close()
  })

  it('starts a native CodeBuddy binary directly without a Node executable', async () => {
    const nativeExecutable = `${sessionRoot}/bin/codebuddy-native`
    writeFileSync(nativeExecutable, '#!/bin/sh\nexit 0\n')
    chmodSync(nativeExecutable, 0o755)

    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeExecutable: nativeExecutable,
      runtimeNodeExecutable: undefined,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'native hello' })

    const options = mockCreateSession.mock.calls[0]?.[0]
    expect(options.pathToCodebuddyCode).toMatch(/codebuddy-native\.exe$/)
    expect(options).not.toHaveProperty('executable')
  })

  it('keeps self-configured provider credentials inside the Worker Query options', async () => {
    const session = await createCodeBuddyWorkerSession(config)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'hello' })

    expect(mockCreateSession).toHaveBeenCalledWith(
      expect.objectContaining({
        cwd: defaultWorkdir,
        pathToCodebuddyCode: runtimeEntry,
        executable: engineNode,
        model: 'model-a',
        sessionId: expect.any(String),
        permissionMode: 'bypassPermissions',
        maxTurns: 500,
        settingSources: ['user', 'project'],
        systemPrompt: { append: 'system-a' },
        env: expect.objectContaining({
          PATH: '/managed/bin',
        }),
        extraArgs: expect.objectContaining({
          settings: expect.stringContaining('CODEBUDDY_API_KEY'),
        }),
      }),
    )
    const options = mockCreateSession.mock.calls[0][0] as {
      extraArgs: { settings: string }
      env: Record<string, string>
    }
    expect(JSON.parse(options.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-a',
      CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
      PATH: '/managed/bin',
    })
    expect(mockCreateSession.mock.results[0]?.value.connect).toHaveBeenCalledOnce()
    await session.close()
  })

  it('prepends the session wrapper directory to the CodeBuddy shell PATH', async () => {
    const session = await createCodeBuddyWorkerSession(config)
    await session.prompt({ inputId: crypto.randomUUID(), text: 'shell path hello' })

    const options = mockCreateSession.mock.calls[0][0] as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    // CodeBuddy 的 shell 先 source 登录快照，快照会覆盖 Worker PATH 首位；这个变量在
    // 快照之后置顶，保证 beecodeai 命中会话 guard wrapper。
    expect(options.env.CODEBUDDY_SHELL_PREPEND_PATH).toBe('/sessions/task-a/wrappers')
    expect(JSON.parse(options.extraArgs.settings).env.CODEBUDDY_SHELL_PREPEND_PATH).toBe(
      '/sessions/task-a/wrappers',
    )
    await session.close()
  })

  it('keeps builtin login sessions free of provider settings and credentials', async () => {
    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeEnv: {
        ...config.runtimeEnv,
        CODEBUDDY_API_KEY: 'daemon-codebuddy-key',
        CODEBUDDY_BASE_URL: 'https://daemon-codebuddy.test/v1',
        CODEBUDDY_MODEL: 'daemon-codebuddy-model',
        OPENAI_API_KEY: 'daemon-openai-key',
        OPENAI_BASE_URL: 'https://daemon-openai.test/v1',
        OPENAI_MODEL: 'daemon-openai-model',
        MCP_SERVER_API_KEY: 'mcp-tool-key',
        INTERNAL_TOOL_ENDPOINT: 'http://tool.internal',
        CUSTOM_MODEL_CONFIG: 'tool-model-config',
        CODEBUDDY_INTERNET_ENVIRONMENT: 'ioa',
      },
      providerEnv: { CODEBUDDY_MODEL: 'builtin-model' },
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'builtin hello' })

    const options = mockCreateSession.mock.calls[0][0] as {
      extraArgs?: unknown
      env: Record<string, string>
    }
    expect(options.extraArgs).toBeUndefined()
    for (const key of [
      'CODEBUDDY_API_KEY',
      'CODEBUDDY_BASE_URL',
      'CODEBUDDY_MODEL',
      'OPENAI_API_KEY',
      'OPENAI_BASE_URL',
      'OPENAI_MODEL',
    ]) {
      expect(options.env).not.toHaveProperty(key)
    }
    expect(options.env).toMatchObject({
      HOME: `${sessionRoot}/home`,
      CODEBUDDY_CONFIG_DIR: `${sessionRoot}/config`,
      MCP_SERVER_API_KEY: 'mcp-tool-key',
      INTERNAL_TOOL_ENDPOINT: 'http://tool.internal',
      CUSTOM_MODEL_CONFIG: 'tool-model-config',
      CODEBUDDY_INTERNET_ENVIRONMENT: 'internal',
      CODEBUDDY_INTERNET_ENVIROMENT: 'legacy-internal',
      CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT: 'internal',
      ENV_PRODUCT_CLI_ACCOUNT_TYPE: 'personal',
    })
    expect(options.env.CODEBUDDY_AUTH_TOKEN).toBeUndefined()
    await session.close()
  })

  it('does not leak PATH or provider settings between Worker sessions', async () => {
    const sessionA = await createCodeBuddyWorkerSession(config)
    await sessionA.prompt({ inputId: crypto.randomUUID(), text: 'a' })
    const sessionB = await createCodeBuddyWorkerSession({
      ...config,
      sessionId: 239891,
      taskId: 1020,
      agentId: 346360,
      runtimeEnv: {
        PATH: '/managed/bin-b',
        OPENAI_API_KEY: 'daemon-openai-key',
        OPENAI_BASE_URL: 'https://daemon-openai.test/v1',
      },
      providerEnv: {
        CODEBUDDY_API_KEY: 'key-b',
        CODEBUDDY_BASE_URL: 'https://provider-b.test/v1',
        CODEBUDDY_MODEL: 'model-b',
      },
    })
    await sessionB.prompt({ inputId: crypto.randomUUID(), text: 'b' })

    const optionsA = mockCreateSession.mock.calls[0][0] as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    const optionsB = mockCreateSession.mock.calls[1][0] as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    expect(optionsA.env.PATH).toBe('/managed/bin')
    expect(optionsA.env.BEECODEAI_AGENT_ID).toBeUndefined()
    expect(JSON.parse(optionsA.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-a',
      CODEBUDDY_BASE_URL: 'https://provider-a.test/v1',
    })
    expect(optionsB.env.PATH).toBe('/managed/bin-b')
    expect(optionsB.env.BEECODEAI_AGENT_ID).toBeUndefined()
    expect(JSON.parse(optionsB.extraArgs.settings).env).toMatchObject({
      CODEBUDDY_API_KEY: 'key-b',
      CODEBUDDY_BASE_URL: 'https://provider-b.test/v1',
    })
    expect(optionsB.env).not.toHaveProperty('OPENAI_API_KEY')
    expect(optionsB.env).not.toHaveProperty('OPENAI_BASE_URL')
    expect(JSON.parse(optionsB.extraArgs.settings).env).not.toHaveProperty('OPENAI_API_KEY')
    expect(JSON.parse(optionsB.extraArgs.settings).env).not.toHaveProperty('OPENAI_BASE_URL')
    await sessionA.close()
    await sessionB.close()
  })

  it('uses the persisted runtime session ID for the first resumed turn', async () => {
    persistTranscript('codebuddy-native-id')

    const session = await createCodeBuddyWorkerSession({
      ...config,
      runtimeSessionId: 'codebuddy-native-id',
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'resume hello' })

    expect(mockResumeSession).toHaveBeenCalledWith(
      'codebuddy-native-id',
      expect.objectContaining({ cwd: defaultWorkdir }),
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('codebuddy-native-id')
    await session.close()
  })

  it('finds a persisted session under the shared identity HOME without a config override', async () => {
    const runtimeSessionId = 'identity-home-native-id'
    const compressedWorkdir = defaultWorkdir.replace(/[/\\:]/g, '-').replace(/^-+|-+$/g, '')
    const transcriptDir = `${sessionRoot}/identity-home/.codebuddy/projects/${compressedWorkdir}`
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(`${transcriptDir}/${runtimeSessionId}.jsonl`, '{}\n')

    const session = await createCodeBuddyWorkerSession({
      ...config,
      codebuddyIdentityEnv: { HOME: `${sessionRoot}/identity-home` },
      runtimeSessionId,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'resume identity home hello' })

    expect(session.runtimeSessionId).toBe(runtimeSessionId)
    await session.close()
  })

  it('finds a persisted session under the canonical workdir used by CodeBuddy', async () => {
    const canonicalWorkdir = `${sessionRoot}/private/var/workspace-a`
    const linkedRoot = `${sessionRoot}/var`
    const linkedWorkdir = `${linkedRoot}/workspace-a`
    mkdirSync(canonicalWorkdir, { recursive: true })
    symlinkSync(`${sessionRoot}/private/var`, linkedRoot)
    const projectDir = canonicalWorkdir.replace(/[/\\:]/g, '-').replace(/^-+|-+$/g, '')
    const transcriptDir = `${sessionRoot}/config/projects/${projectDir}`
    mkdirSync(transcriptDir, { recursive: true })
    writeFileSync(`${transcriptDir}/canonical-native-id.jsonl`, '{}\n')

    const session = await createCodeBuddyWorkerSession({
      ...config,
      workdir: linkedWorkdir,
      runtimeSessionId: 'canonical-native-id',
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'resume canonical hello' })

    expect(session.runtimeSessionId).toBe('canonical-native-id')
    await session.close()
  })

  it('returns resume-invalid when the persisted transcript does not exist', async () => {
    const error = await createCodeBuddyWorkerSession({
      ...config,
      runtimeSessionId: 'missing-native-id',
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(RuntimeWorkerResumeInvalidError)
    expect((error as RuntimeWorkerResumeInvalidError).reason).toBe('not_found')
    expect(mockCreateSession).not.toHaveBeenCalled()
    expect(mockResumeSession).not.toHaveBeenCalled()
  })

  it('maps the resolved compaction threshold to CODEBUDDY_AUTO_COMPACT_WINDOW', async () => {
    const session = await createCodeBuddyWorkerSession({
      ...config,
      contextWindow: 200_000,
      contextCompactionPercent: 60,
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'compact hello' })

    const options = mockCreateSession.mock.calls[0][0] as {
      env: Record<string, string>
      extraArgs: { settings: string }
    }
    // floor(200000 * 60 / 100 / 0.7) = 171428
    expect(options.env.CODEBUDDY_AUTO_COMPACT_WINDOW).toBe('171428')
    expect(JSON.parse(options.extraArgs.settings).env.CODEBUDDY_AUTO_COMPACT_WINDOW).toBe('171428')
    expect(options.env).not.toHaveProperty('CODEBUDDY_AUTOCOMPACT_PCT_OVERRIDE')
    await session.close()
  })

  it('does not set CODEBUDDY_AUTO_COMPACT_WINDOW without percent or window', async () => {
    const cases: Array<{ contextWindow?: number; contextCompactionPercent?: number | null }> = [
      {},
      { contextWindow: 200_000 },
      { contextWindow: 200_000, contextCompactionPercent: null },
      { contextCompactionPercent: 60 },
      { contextWindow: 0, contextCompactionPercent: 60 },
    ]
    for (const compaction of cases) {
      vi.clearAllMocks()
      mockCreateSession.mockImplementation(() => sessionStub())
      const session = await createCodeBuddyWorkerSession({ ...config, ...compaction })
      await session.prompt({ inputId: crypto.randomUUID(), text: 'no compaction' })
      const options = mockCreateSession.mock.calls[0][0] as { env: Record<string, string> }
      expect(options.env).not.toHaveProperty('CODEBUDDY_AUTO_COMPACT_WINDOW')
      await session.close()
    }
  })

  it('wires the resolved reasoning effort onto SDK Options.effort', async () => {
    const session = await createCodeBuddyWorkerSession({
      ...config,
      reasoningEffort: 'high',
    })
    await session.prompt({ inputId: crypto.randomUUID(), text: 'effort hello' })

    expect(mockCreateSession).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high' }))
    await session.close()
  })

  it('rejects an unsupported reasoning effort instead of silently dropping it', async () => {
    await expect(
      createCodeBuddyWorkerSession({ ...config, reasoningEffort: 'turbo' }),
    ).rejects.toThrow('unsupported reasoningEffort: turbo')
    expect(mockCreateSession).not.toHaveBeenCalled()
  })
})
