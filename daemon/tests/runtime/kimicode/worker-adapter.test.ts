import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createKimiWorkerSession,
  type KimiWorkerResumeInvalidError,
} from '../../../src/runtime/kimicode/worker-adapter'
import type { ResolvedWorkerConfig } from '../../../src/runtime/worker/worker-protocol'

const mockCreateSession = vi.fn()
const mockResumeSession = vi.fn()
const mockHarnessClose = vi.fn()
const mockGetKaos = vi.fn()
const mockCreateKimiHarness = vi.fn()
const mockWithEnv = vi.fn(() => ({ leakedTaskContext: true }))
const mockBaseKaos = { workerKaos: true, withEnv: mockWithEnv }

vi.mock('@botiverse/kimi-code-sdk', () => ({
  ErrorCodes: {
    SESSION_NOT_FOUND: 'session.not_found',
    SESSION_STATE_NOT_FOUND: 'session.state_not_found',
    SESSION_STATE_INVALID: 'session.state_invalid',
  },
  KimiError: class KimiError extends Error {
    constructor(
      readonly code: string,
      message: string,
    ) {
      super(message)
    }
  },
  createKimiHarness: mockCreateKimiHarness,
}))

const config = {
  runtimeType: 'kimicode',
  sessionId: 'daemon-session',
  taskId: 'task-a',
  agentId: 'agent-a',
  workdir: '/workspace/a',
  messageStorePath: '/messages/a.sqlite',
  runtimeEnv: {},
  providerEnv: {
    OPENAI_API_KEY: 'key-a',
    OPENAI_BASE_URL: 'https://provider-a.example/v1',
    OPENAI_MODEL: 'model-a[128k]',
  },
  systemPrompt: 'system-a',
} as ResolvedWorkerConfig

function kimiSession(id = 'kimi-native-id') {
  return {
    id,
    onEvent: vi.fn(() => () => {}),
    setApprovalHandler: vi.fn(),
    prompt: vi.fn(),
    steer: vi.fn(),
    cancel: vi.fn(),
    getUsage: vi.fn(),
    getStatus: vi.fn(),
    close: vi.fn(),
  }
}

describe('createKimiWorkerSession', () => {
  let savedEnv: NodeJS.ProcessEnv

  beforeEach(() => {
    savedEnv = { ...process.env }
    process.env.PATH = '/session/wrappers:/daemon/bin:/user/bin'
    delete process.env.BEECODEAI_AGENT_ID
    delete process.env.BEECODEAI_TASK_ID
    vi.clearAllMocks()
    mockGetKaos.mockResolvedValue(mockBaseKaos)
    mockCreateSession.mockResolvedValue(kimiSession())
    mockResumeSession.mockResolvedValue(kimiSession('resumed-native-id'))
    mockCreateKimiHarness.mockReturnValue({
      createSession: mockCreateSession,
      resumeSession: mockResumeSession,
      close: mockHarnessClose,
      rpc: { core: { getKaos: mockGetKaos } },
    })
  })

  afterEach(() => {
    for (const key of Object.keys(process.env)) {
      if (!(key in savedEnv)) delete process.env[key]
    }
    Object.assign(process.env, savedEnv)
  })

  it('creates the harness with this Worker process env and preserves Kimi session semantics', async () => {
    const session = await createKimiWorkerSession(config)

    expect(mockCreateKimiHarness).toHaveBeenCalledWith({})
    expect(process.env).toMatchObject({
      PATH: '/session/wrappers:/daemon/bin:/user/bin',
      KIMI_MODEL_PROVIDER_TYPE: 'openai',
      KIMI_MODEL_API_KEY: 'key-a',
      KIMI_MODEL_BASE_URL: 'https://provider-a.example/v1',
      KIMI_MODEL_NAME: 'model-a',
    })
    expect(process.env.BEECODEAI_AGENT_ID).toBeUndefined()
    expect(process.env.BEECODEAI_TASK_ID).toBeUndefined()
    expect(mockCreateSession).toHaveBeenCalledWith({
      id: 'daemon-session',
      workDir: '/workspace/a',
      permission: 'yolo',
      kaos: mockBaseKaos,
    })
    expect(mockWithEnv).not.toHaveBeenCalled()
    expect(session.runtimeSessionId).toBe('kimi-native-id')
  })

  it('maps only Kimi explicit missing or corrupt session codes to resume-invalid', async () => {
    mockResumeSession.mockRejectedValueOnce(
      Object.assign(new Error('missing'), { code: 'session.not_found' }),
    )

    await expect(
      createKimiWorkerSession({ ...config, runtimeSessionId: 'old-id' }),
    ).rejects.toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'not_found',
    } satisfies Partial<KimiWorkerResumeInvalidError>)

    mockResumeSession.mockRejectedValueOnce(
      Object.assign(new Error('state broken'), { code: 'session.state_invalid' }),
    )
    await expect(
      createKimiWorkerSession({ ...config, runtimeSessionId: 'old-id' }),
    ).rejects.toMatchObject({
      name: 'RuntimeWorkerResumeInvalidError',
      reason: 'corrupt',
    } satisfies Partial<KimiWorkerResumeInvalidError>)
  })

  it('propagates authentication, provider, network, and unknown resume failures', async () => {
    const fatal = Object.assign(new Error('provider rejected credentials'), {
      code: 'auth.unauthorized',
    })
    mockResumeSession.mockRejectedValueOnce(fatal)

    await expect(createKimiWorkerSession({ ...config, runtimeSessionId: 'old-id' })).rejects.toBe(
      fatal,
    )
    expect(mockCreateSession).not.toHaveBeenCalled()
  })
})
