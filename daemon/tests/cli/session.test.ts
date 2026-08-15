/**
 * CLI session 命令测试
 *
 * 验证 session 子命令的参数映射和注册。
 * 用 vi.mock 替换固定 endpoint client，运行命令后检查唯一 transport 及参数。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetAuthorTaskId } = vi.hoisted(() => ({
  mockGetAuthorTaskId: vi.fn<() => string | null>(() => null),
}))

vi.mock('../../src/cli/shared.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/cli/shared.js')>()
  return {
    ...actual,
    serverApiCall: vi.fn().mockResolvedValue({}),
    daemonApiCall: vi.fn().mockResolvedValue({}),
    getAuthorTaskId: mockGetAuthorTaskId,
  }
})

import { Command } from 'commander'
import { registerSessionCommands } from '../../src/cli/commands/session.js'
import { daemonApiCall, serverApiCall } from '../../src/cli/shared.js'

describe('session CLI 命令注册', () => {
  let program: Command

  beforeEach(() => {
    program = new Command()
    registerSessionCommands(program)
  })

  it('注册 session 顶级命令', () => {
    const cmd = program.commands.find((c) => c.name() === 'session')
    expect(cmd).toBeDefined()
    expect(cmd?.description()).toContain('Session')
  })

  const expectedSubCommands = ['list', 'get', 'messages', 'interrupt', 'close', 'abandon']

  for (const name of expectedSubCommands) {
    it(`注册 ${name} 子命令`, () => {
      const sessionCmd = program.commands.find((c) => c.name() === 'session')!
      const sub = sessionCmd.commands.find((c) => c.name() === name)
      expect(sub).toBeDefined()
    })
  }
})

describe('session CLI 参数映射', () => {
  async function runSessionCommand(args: string[]): Promise<void> {
    const program = new Command()
    registerSessionCommands(program)
    await program.parseAsync(['node', 'test', 'session', ...args])
  }

  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.mocked(serverApiCall).mockReset()
    vi.mocked(serverApiCall).mockResolvedValue({ items: [] })
    vi.mocked(daemonApiCall).mockReset()
    vi.mocked(daemonApiCall).mockResolvedValue([])
    mockGetAuthorTaskId.mockReturnValue('task-ctx')
  })

  // ─── list ───────────────────────────────────────────────────────

  it('session list 不传参时使用 session context taskId', async () => {
    await runSessionCommand(['list'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', { taskId: 'task-ctx' })
  })

  it('session list 缺少显式和 session context task id 时 fail-fast', async () => {
    mockGetAuthorTaskId.mockReturnValue(null)
    const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit:${code}`)
    }) as never)

    await expect(runSessionCommand(['list'])).rejects.toThrow('exit:1')
    expect(exit).toHaveBeenCalledWith(1)
    expect(serverApiCall).not.toHaveBeenCalled()
  })

  it('session list 传 --task-id 手动指定', async () => {
    await runSessionCommand(['list', '--task-id', 'manual-task'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', { taskId: 'manual-task' })
  })

  it('session list 传 --agent-id 筛选', async () => {
    await runSessionCommand(['list', '--agent-id', 'agent-x'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 'task-ctx',
      agentId: 'agent-x',
    })
  })

  it('session list 传 --status 筛选', async () => {
    await runSessionCommand(['list', '--status', 'turn-running'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 'task-ctx',
      lastStatus: 'turn_running',
    })
  })

  it('session list 所有参数组合', async () => {
    await runSessionCommand(['list', '--task-id', 't1', '--agent-id', 'a1', '--status', 'idle'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 't1',
      agentId: 'a1',
      lastStatus: 'idle',
    })
  })

  // ─── get ─────────────────────────────────────────────────────────

  it('session get 传 --id', async () => {
    await runSessionCommand(['get', '--id', 'sess-1'])
    expect(serverApiCall).toHaveBeenCalledWith('session/get', { sessionId: 'sess-1' })
  })

  // ─── messages ────────────────────────────────────────────────────

  it('session messages 基础调用', async () => {
    vi.mocked(daemonApiCall).mockResolvedValue({ messages: [], snapshotSeq: 0, hasMore: false })
    await runSessionCommand(['messages', '--id', 'sess-1'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/messages', { sessionId: 'sess-1' })
  })

  it('session messages 传 --before-seq 和 --limit', async () => {
    vi.mocked(daemonApiCall).mockResolvedValue({ messages: [], snapshotSeq: 0, hasMore: false })
    await runSessionCommand(['messages', '--id', 'sess-1', '--before-seq', '42', '--limit', '10'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/messages', {
      sessionId: 'sess-1',
      beforeSeq: 42,
      limit: 10,
    })
  })

  // ─── interrupt ───────────────────────────────────────────────────

  it('session interrupt 传 sessionId', async () => {
    await runSessionCommand(['interrupt', '--id', 'sess-1'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/interrupt', { sessionId: 'sess-1' })
  })

  // ─── close ───────────────────────────────────────────────────────

  it('session close 传 id', async () => {
    await runSessionCommand(['close', '--id', 'sess-1'])
    expect(serverApiCall).toHaveBeenCalledWith('session/close', { sessionId: 'sess-1' })
  })

  // ─── abandon ─────────────────────────────────────────────────────

  it('session abandon 传 id', async () => {
    await runSessionCommand(['abandon', '--id', 'sess-1'])
    expect(serverApiCall).toHaveBeenCalledWith('session/abandon', { sessionId: 'sess-1' })
  })

  it.each([
    ['git-status', 'daemon/session/gitStatus'],
    ['context-usage', 'daemon/session/contextUsage'],
    ['cleanup', 'daemon/session/cleanup'],
  ])('routes session %s only through Daemon', async (command, method) => {
    await runSessionCommand([command, '--id', 'sess-1'])
    expect(daemonApiCall).toHaveBeenCalledWith(method, { sessionId: 'sess-1' })
    expect(serverApiCall).not.toHaveBeenCalled()
  })
})
