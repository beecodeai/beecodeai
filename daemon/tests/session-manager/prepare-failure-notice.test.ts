import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ResourceMaterializationError } from '../../src/session-manager/resource-materialization'
import { persistPrepareFailureNotice } from '../../src/session-manager/session-composition'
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

    const storePath = join(dir, 'tasks', '1013', 'sessions', '335153.sqlite')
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

    const storePath = join(dir, 'tasks', '1013', 'sessions', '335153.sqlite')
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
