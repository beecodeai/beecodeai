/**
 * CLI session 命令测试
 *
 * 验证 session 子命令的参数映射和注册。
 * 用 vi.mock 替换固定 endpoint client，运行命令后检查唯一 transport 及参数。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { mockGetAuthorTaskId } = vi.hoisted(() => ({
  mockGetAuthorTaskId: vi.fn<() => number | null>(() => null),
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
    mockGetAuthorTaskId.mockReturnValue(1022)
  })

  // ─── list ───────────────────────────────────────────────────────

  it('session list 不传参时使用 session context taskId', async () => {
    await runSessionCommand(['list'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', { taskId: 1022 })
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
    await runSessionCommand(['list', '--task-id', '1001'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', { taskId: 1001 })
  })

  it('session list 传 --agent-id 筛选', async () => {
    await runSessionCommand(['list', '--agent-id', '263662'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 1022,
      agentId: 263662,
    })
  })

  it('session list 传 --status 筛选', async () => {
    await runSessionCommand(['list', '--status', 'turn-running'])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 1022,
      lastStatus: 'turn_running',
    })
  })

  it('session list 所有参数组合', async () => {
    await runSessionCommand([
      'list',
      '--task-id',
      '1013',
      '--agent-id',
      '603396',
      '--status',
      'idle',
    ])
    expect(serverApiCall).toHaveBeenCalledWith('session/list', {
      taskId: 1013,
      agentId: 603396,
      lastStatus: 'idle',
    })
  })

  // ─── get ─────────────────────────────────────────────────────────

  it('session get 传 --id', async () => {
    await runSessionCommand(['get', '--id', '754848'])
    expect(serverApiCall).toHaveBeenCalledWith('session/get', { sessionId: 754848 })
  })

  // ─── messages ────────────────────────────────────────────────────

  it('session messages 基础调用', async () => {
    vi.mocked(daemonApiCall).mockResolvedValue({ messages: [], snapshotSeq: 0, hasMore: false })
    await runSessionCommand(['messages', '--id', '754848'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/messages', { sessionId: 754848 })
  })

  it('session messages 传 --before-seq 和 --limit', async () => {
    vi.mocked(daemonApiCall).mockResolvedValue({ messages: [], snapshotSeq: 0, hasMore: false })
    await runSessionCommand(['messages', '--id', '754848', '--before-seq', '42', '--limit', '10'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/messages', {
      sessionId: 754848,
      beforeSeq: 42,
      limit: 10,
    })
  })

  // ─── interrupt ───────────────────────────────────────────────────

  it('session interrupt 传 sessionId', async () => {
    await runSessionCommand(['interrupt', '--id', '754848'])
    expect(daemonApiCall).toHaveBeenCalledWith('daemon/session/interrupt', { sessionId: 754848 })
  })

  // ─── close ───────────────────────────────────────────────────────

  it('session close 传 id', async () => {
    await runSessionCommand(['close', '--id', '754848'])
    expect(serverApiCall).toHaveBeenCalledWith('session/close', { sessionId: 754848 })
  })

  // ─── abandon ─────────────────────────────────────────────────────

  it('session abandon 传 id', async () => {
    await runSessionCommand(['abandon', '--id', '754848'])
    expect(serverApiCall).toHaveBeenCalledWith('session/abandon', { sessionId: 754848 })
  })

  it.each([
    ['git-status', 'daemon/session/gitStatus'],
    ['context-usage', 'daemon/session/contextUsage'],
  ])('routes session %s only through Daemon', async (command, method) => {
    await runSessionCommand([command, '--id', '754848'])
    expect(daemonApiCall).toHaveBeenCalledWith(method, { sessionId: 754848 })
    expect(serverApiCall).not.toHaveBeenCalled()
  })
})
