import { decode } from '@toon-format/toon'
import { describe, expect, it } from 'vitest'
import { isCommanderError, runCli } from '../../src/cli/run-cli'
import { encodeSessionContext } from '../../src/session-context'

const context = encodeSessionContext({
  serverUrl: 'https://server.example.test',
  daemonUrl: 'https://daemon.example.test',
  sessionId: 11,
  agentId: 22,
  taskId: 33,
  computerToken: '1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
})

describe('runCli', () => {
  it('does not inherit a parent context when the invocation environment is empty', async () => {
    const fetch = async () => {
      throw new Error('must not make an HTTP request')
    }

    const result = await runCli({
      argv: ['task', 'create', '--repo-id', '1', '--title', 'title', '--source-event', '42'],
      env: {},
      fetch,
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('无法确定 Agent 身份：缺少 session context')
    expect(result.requests).toEqual([])
  })

  it('keeps root help independent from malformed context and fetch', async () => {
    const result = await runCli({
      argv: ['--help'],
      env: { BEECODEAI_SESSION_CONTEXT: 'invalid!' },
      fetch: async () => {
        throw new Error('root help must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Usage: beecodeai')
    expect(result.requests).toEqual([])
  })

  it('keeps root version independent from malformed context and fetch', async () => {
    const result = await runCli({
      argv: ['--version'],
      env: { BEECODEAI_SESSION_CONTEXT: 'invalid!' },
      fetch: async () => {
        throw new Error('root version must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout.trim()).toBe('开发构建')
    expect(result.requests).toEqual([])
  })

  it('returns output while forwarding it to an injected writer', async () => {
    const writes: string[] = []
    const result = await runCli({
      argv: ['--version'],
      env: {},
      fetch: async () => {
        throw new Error('root version must not fetch')
      },
      stdout: { write: (value) => writes.push(value) },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toBe('开发构建\n')
    expect(writes).toEqual([result.stdout])
  })

  it('uses only the supplied context for a Server request', async () => {
    const requests: Request[] = []
    const result = await runCli({
      argv: ['--json', 'pr', 'view', '--url', 'https://github.com/acme/app/pull/1'],
      env: { BEECODEAI_SESSION_CONTEXT: context },
      fetch: async (input, init) => {
        const request = new Request(input, init)
        requests.push(request)
        return Response.json({ title: 'PR' })
      },
    })

    expect(result.exitCode).toBe(0)
    expect(requests).toHaveLength(1)
    expect(requests[0].url).toBe('https://server.example.test/api/pullRequest/view')
    expect(requests[0].headers.get('authorization')).toBe(
      'Computer 1.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
    )
    expect(requests[0].headers.get('x-beecodeai-caller-session-id')).toBe('11')
    expect(requests[0].headers.get('x-beecodeai-session-context')).toBeNull()
    expect(result.stdout).toContain('"title": "PR"')
  })

  it('does not classify a numeric process error code as a Commander error', () => {
    expect(isCommanderError(Object.assign(new Error('connection refused'), { code: 10061 }))).toBe(
      false,
    )
  })

  it('把缺少 session context 序列化为 CallerSessionMissing', async () => {
    const result = await runCli({
      argv: ['task', 'create', '--repo-id', '1', '--title', 'title', '--source-event', '42'],
      env: {},
      fetch: async () => Response.json({}),
    })
    expect(result.exitCode).toBe(1)
    expect(decode(result.stderr)).toMatchObject({
      code: 'CallerSessionMissing',
      message: expect.stringContaining('无法确定 Agent 身份'),
    })
  })

  it('把本地参数错误序列化为 InvalidParams（不再错标 InternalError）', async () => {
    const result = await runCli({
      argv: ['task', 'get', '--id', 'abc'],
      env: {},
      fetch: async () => Response.json({}),
    })
    expect(result.exitCode).toBe(1)
    expect(decode(result.stderr)).toMatchObject({
      code: 'InvalidParams',
      message: 'Task ID 必须是正整数',
    })
  })

  it('把 commander 解析错误序列化为 InvalidParams 并保留原文', async () => {
    const result = await runCli({
      argv: ['unknown-command'],
      env: {},
      fetch: async () => Response.json({}),
    })
    expect(result.exitCode).toBe(1)
    expect(decode(result.stderr)).toMatchObject({ code: 'InvalidParams' })
    expect(result.stderr).toContain('unknown-command')
    expect(result.stderr).not.toContain('commander.')
  })
})
