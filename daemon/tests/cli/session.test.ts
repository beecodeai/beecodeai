import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { decode } from '@toon-format/toon'
import { describe, expect, it, vi } from 'vitest'
import { formatTimestamp } from '../../src/cli/formatter'
import { runWithJsonResponse } from './run-cli-test-helpers'

describe('session CLI', () => {
  it.each([
    [
      ['session', 'list'],
      'https://server.example.test/control/api/session/list',
      { taskId: 1019 },
      { items: [] },
    ],
    [
      ['session', 'list', '--task-id', '1001', '--agent-id', '22', '--status', 'turn-running'],
      'https://server.example.test/control/api/session/list',
      { taskId: 1001, agentId: 22, lastStatus: 'turn_running' },
      { items: [] },
    ],
    [
      ['session', 'get', '--id', '754848'],
      'https://server.example.test/control/api/session/get',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'reset'],
      'https://daemon.example.test/control/api/daemon/session/requestReset',
      { sessionId: 305925 },
      { scheduled: true },
    ],
    [
      ['session', 'interrupt', '--id', '754848'],
      'https://server.example.test/control/api/session/interrupt',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'close', '--id', '754848'],
      'https://server.example.test/control/api/session/close',
      { sessionId: 754848 },
      {},
    ],
    [
      ['session', 'context-usage', '--id', '754848'],
      'https://server.example.test/control/api/session/contextUsage',
      { sessionId: 754848 },
      {},
    ],
  ] as const)('maps %j to its sole transport request', async (argv, url, body, response) => {
    const { result, requests } = await runWithJsonResponse([...argv], response)

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].request.url).toBe(url)
    expect(requests[0].body).toEqual(body)
  })

  it('renders list rows from canonical session fields', async () => {
    const { result } = await runWithJsonResponse(['session', 'list'], {
      items: [
        {
          id: 3250,
          taskId: 43068,
          agentId: 53,
          computerId: 7,
          desiredState: 'ended',
          desiredReason: 'agent_paused',
          lastStatus: 'idle',
          lastStatusAt: 1756512345678,
          createdAt: 1756500000000,
          updatedAt: 1756512345678,
          desiredEndedAt: 1756512345678,
        },
        {
          // 未上报过 runtime 状态的结束会话：canonical 可空字段为 null
          id: 3251,
          taskId: 43068,
          agentId: 69,
          computerId: 7,
          desiredState: 'ended',
          desiredReason: null,
          lastStatus: null,
          lastStatusAt: null,
          createdAt: 1756500000000,
          updatedAt: 1756512345678,
          desiredEndedAt: null,
        },
      ],
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as {
      items: Array<Record<string, unknown>>
    }
    const [row, nullRow] = decoded.items
    expect(row).toMatchObject({
      id: 3250,
      agentId: 53,
      desiredState: 'ended',
      lastStatus: 'idle',
      desiredReason: 'agent_paused',
    })
    expect(row?.desiredEndedAt).toBe(formatTimestamp(1756512345678))
    expect(nullRow).toMatchObject({ id: 3251, desiredReason: null, desiredEndedAt: null })
  })

  it('renders get detail from canonical session fields without phantom workdir/storePath', async () => {
    const { result } = await runWithJsonResponse(['session', 'get', '--id', '3250'], {
      id: 3250,
      taskId: 43068,
      agentId: 53,
      computerId: 7,
      desiredState: 'ended',
      desiredReason: 'agent_paused',
      lastStatus: 'idle',
      lastStatusAt: 1756512345678,
      createdAt: 1756500000000,
      updatedAt: 1756512345678,
      desiredEndedAt: 1756512345678,
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toMatchObject({
      id: 3250,
      desiredState: 'ended',
      lastStatus: 'idle',
      desiredReason: 'agent_paused',
    })
    expect(decoded.desiredEndedAt).toBe(formatTimestamp(1756512345678))
    expect(result.stdout).not.toContain('工作目录')
    expect(result.stdout).not.toContain('消息存储')
  })

  it('get 补充本机存在的 workdir 与 storePath', async () => {
    const root = mkdtempSync(join(tmpdir(), 'session-get-paths-'))
    const taskId = 43068
    const agentId = 53
    const sessionId = 3250
    const workdir = join(root, 'tasks', String(taskId), 'workdirs', String(agentId))
    const sessionsDir = join(root, 'tasks', String(taskId), 'sessions')
    mkdirSync(workdir, { recursive: true })
    mkdirSync(sessionsDir, { recursive: true })
    writeFileSync(join(sessionsDir, `${sessionId}.sqlite`), '')
    vi.stubEnv('BEECODEAI_DIR', root)
    try {
      const { result } = await runWithJsonResponse(['session', 'get', '--id', '3250'], {
        id: sessionId,
        taskId,
        agentId,
        computerId: 7,
        desiredState: 'active',
        desiredReason: null,
        lastStatus: 'idle',
        lastStatusAt: null,
        createdAt: 1756500000000,
        updatedAt: 1756512345678,
        desiredEndedAt: null,
      })

      expect(result.exitCode).toBe(0)
      const decoded = decode(result.stdout.trim()) as Record<string, unknown>
      expect(decoded.workdir).toBe(workdir)
      expect(decoded.storePath).toBe(join(sessionsDir, `${sessionId}.sqlite`))
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('get 不猜路径：本机不存在时不返回这两项', async () => {
    const root = mkdtempSync(join(tmpdir(), 'session-get-paths-empty-'))
    vi.stubEnv('BEECODEAI_DIR', root)
    try {
      const { result } = await runWithJsonResponse(['session', 'get', '--id', '3250'], {
        id: 3250,
        taskId: 43068,
        agentId: 53,
        computerId: 7,
        desiredState: 'ended',
        desiredReason: 'close',
        lastStatus: 'ended',
        lastStatusAt: null,
        createdAt: 1756500000000,
        updatedAt: 1756512345678,
        desiredEndedAt: 1756512345678,
      })

      expect(result.exitCode).toBe(0)
      const decoded = decode(result.stdout.trim()) as Record<string, unknown>
      expect(decoded.workdir).toBeUndefined()
      expect(decoded.storePath).toBeUndefined()
    } finally {
      vi.unstubAllEnvs()
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('reset help 说明执行时机与交接建议，且不发任何请求', async () => {
    const { result, requests } = await runWithJsonResponse(['session', 'reset', '--help'], {})

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('本轮结束后结束当前会话，用任务事件重建后继续')
    expect(result.stdout).toContain('建议先发一条简短交接评论，再执行；交接会进新会话的首屏。')
    expect(requests).toHaveLength(0)
  })

  it('close prints the acceptance result instead of a phantom detail', async () => {
    const { result } = await runWithJsonResponse(['session', 'close', '--id', '3250'], {
      accepted: true,
      sessionId: 3250,
    })

    expect(result.exitCode).toBe(0)
    const decoded = decode(result.stdout.trim()) as Record<string, unknown>
    expect(decoded).toEqual({ accepted: true, sessionId: 3250 })
    expect(result.stdout).not.toContain('期望状态')
  })

  it('fails list before HTTP when neither argument nor context supplies taskId', async () => {
    const { result, requests } = await runWithJsonResponse(
      ['session', 'list'],
      { items: [] },
      { env: {} },
    )

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('session list 必须提供 --task-id 或 session context')
    expect(requests).toEqual([])
  })
})
