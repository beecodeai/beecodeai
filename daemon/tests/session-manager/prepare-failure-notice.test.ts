import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../../src/session/message-store/sqlite-store'
import { shouldContinueFromFacts } from '../../src/session/restart-continuation'
import { ResourceMaterializationError } from '../../src/session-manager/resource-materialization'
import {
  persistPrepareFailureNotice,
  persistRepoPreparationNotice,
} from '../../src/session-manager/session-prepare-notices'
import { repoPreparationWarning } from '../../src/session-manager/session-workdir'
import { SessionManager } from '../../src/session-manager/session-manager'

const dirs: string[] = []

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })))
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

describe('persistPrepareFailureNotice', () => {
  it('writes a normalized SessionTerminated service message readable through session/messages', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-failure-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const detail = 'Invalid execution context (task.isPinned: Required)'
    const notice = `服务提示：本次会话启动失败：${detail}。请检查设备与版本后重试。`

    persistPrepareFailureNotice({
      sessionId: 335153,
      taskId: 1013,
      runtimeType: 'claude',
      error: new ResourceMaterializationError('network', false, { cause: new Error(detail) }),
    })

    const storePath = join(dir, 'session-stores', '1013', '335153.sqlite')
    const manager = new SessionManager({
      prepare: vi.fn(),
      resolveMessageStorePath: async () => storePath,
    })
    const result = await manager.messages({ sessionId: 335153, limit: 10 })

    expect(result.events).toEqual([
      {
        sessionId: 335153,
        seq: 2,
        timestamp: expect.any(Number),
        type: 'SessionTerminated',
        data: {
          reason: 'dead',
          notice,
          error: { code: 'PREPARE_FAILED', message: detail },
        },
      },
    ])
  })

  it('falls back to the error message when there is no cause chain', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-failure-no-cause-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)

    persistPrepareFailureNotice({
      sessionId: 335153,
      taskId: 1013,
      runtimeType: null,
      error: new Error('Runtime open failed'),
    })

    const storePath = join(dir, 'session-stores', '1013', '335153.sqlite')
    const manager = new SessionManager({
      prepare: vi.fn(),
      resolveMessageStorePath: async () => storePath,
    })
    const result = await manager.messages({ sessionId: 335153, limit: 10 })

    expect(result.events).toMatchObject([
      {
        type: 'SessionTerminated',
        data: {
          reason: 'dead',
          notice: '服务提示：本次会话启动失败：Runtime open failed。请检查设备与版本后重试。',
          error: { code: 'PREPARE_FAILED', message: 'Runtime open failed' },
        },
      },
    ])
  })

  it('keeps a hard-crash session eligible for restart continuation (no lifecycle terminal)', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'prepare-failure-crash-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const storePath = join(dir, 'session-stores', '1013', '335153.sqlite')

    // 硬崩溃现场：只有一个未收口的 TurnStarted，没有任何终态事实。
    const seedWriter = new SessionMessageWriter(335153, storePath)
    seedWriter.append(
      {
        runtimeType: 'claude',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }),
      },
      [],
    )
    seedWriter.close()

    persistPrepareFailureNotice({
      sessionId: 335153,
      taskId: 1013,
      runtimeType: 'claude',
      error: new Error('prepare blew up'),
    })

    const reader = new SessionMessageReader(335153, storePath)
    const shouldContinue = shouldContinueFromFacts(reader.listControlFacts(0))
    const normalized = reader.listNormalizedRange({ afterSeq: 0, limit: 10 })
    reader.close()

    // 服务消息不能写出一条生命周期终态，否则会压制规则 C 的硬崩溃续跑。
    expect(shouldContinue).toBe(true)
    // 展示不受影响：详情页读的 normalized 行仍在。
    expect(normalized.messages).toHaveLength(1)
    expect(normalized.messages[0]?.contentType).toBe('SessionTerminated')
  })

  it('logs and does not throw when the store cannot be written', () => {
    const onError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    expect(() =>
      persistPrepareFailureNotice({
        sessionId: 335153,
        taskId: 0,
        runtimeType: null,
        error: new Error('boom'),
      }),
    ).not.toThrow()
    expect(onError).toHaveBeenCalled()
  })
})
describe('persistRepoPreparationNotice', () => {
  it('writes a system notification the session detail page already renders', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-not-ready-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const text = repoPreparationWarning('Host key verification failed.')

    persistRepoPreparationNotice({
      sessionId: 44545,
      taskId: 44544,
      runtimeType: 'deepseekharness',
      text,
    })

    const storePath = join(dir, 'session-stores', '44544', '44545.sqlite')
    const manager = new SessionManager({
      prepare: vi.fn(),
      resolveMessageStorePath: async () => storePath,
    })
    const result = await manager.messages({ sessionId: 44545, limit: 10 })

    expect(result.events).toMatchObject([
      {
        type: 'SDKMessage',
        data: {
          type: 'system',
          subtype: 'notification',
          key: 'repo_not_ready',
          text,
          priority: 'immediate',
          sessionId: '44545',
        },
      },
    ])
  })

  it('does not create a lifecycle fact, so restart continuation still works', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'repo-not-ready-continuation-'))
    dirs.push(dir)
    vi.stubEnv('BEECODEAI_DIR', dir)
    const storePath = join(dir, 'session-stores', '44544', '44545.sqlite')

    const seedWriter = new SessionMessageWriter(44545, storePath)
    seedWriter.append(
      {
        runtimeType: 'deepseekharness',
        kind: 'raw',
        contentType: 'control_fact',
        refSeq: null,
        content: JSON.stringify({ type: 'TurnStarted', turnId: 1 }),
      },
      [],
    )
    seedWriter.close()

    persistRepoPreparationNotice({
      sessionId: 44545,
      taskId: 44544,
      runtimeType: 'deepseekharness',
      text: '代码库未就绪',
    })

    const reader = new SessionMessageReader(44545, storePath)
    expect(shouldContinueFromFacts(reader.listControlFacts(0))).toBe(true)
  })
})

describe('repoPreparationWarning', () => {
  it('keeps the "可能空白或旧内容" meaning and carries the real reason', () => {
    const text = repoPreparationWarning('Host key verification failed.')

    expect(text).toContain('原因：Host key verification failed.')
    expect(text).toContain('可能是空白或旧内容')
    expect(text).not.toContain('代码已准备')
  })

  it('falls back to a placeholder when the reason is empty', () => {
    expect(repoPreparationWarning('  ')).toContain('原因：未知错误')
  })
})
