import { describe, expect, it } from 'vitest'
import { CliRuntime, PROGRAM_SERVER_URL_ENV, PROGRAM_TOKEN_ENV } from '../../src/cli/runtime'

const TOKEN = 'bcpt.7.abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMN'
const SERVER = 'https://server.example.test'

interface RecordedCall {
  url: string
  headers: Headers
}

function makeRuntime(env: Record<string, string | undefined>, calls: RecordedCall[] = []) {
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = input instanceof Request ? input : new Request(String(input), init)
    calls.push({ url: request.url, headers: request.headers })
    return new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof globalThis.fetch
  const runtime = new CliRuntime({ argv: [], env, fetch })
  return { runtime, calls }
}

describe('CLI 程序令牌模式', () => {
  it('设了 token 才进入程序模式', () => {
    expect(makeRuntime({}).runtime.programMode()).toBe(false)
    expect(makeRuntime({ [PROGRAM_TOKEN_ENV]: '  ' }).runtime.programMode()).toBe(false)
    expect(makeRuntime({ [PROGRAM_TOKEN_ENV]: TOKEN }).runtime.programMode()).toBe(true)
  })

  it('serverApiCall 用 Program 头、不带 caller session', async () => {
    const calls: RecordedCall[] = []
    const { runtime } = makeRuntime(
      { [PROGRAM_TOKEN_ENV]: TOKEN, [PROGRAM_SERVER_URL_ENV]: SERVER },
      calls,
    )
    await runtime.serverApiCall('task/list', { limit: 1 })
    expect(calls[0]?.url).toBe(`${SERVER}/api/task/list`)
    expect(calls[0]?.headers.get('authorization')).toBe(`Program ${TOKEN}`)
    expect(calls[0]?.headers.get('x-beecodeai-caller-session-id')).toBeNull()
  })

  it('serverFetch 也用 Program 头', async () => {
    const calls: RecordedCall[] = []
    const { runtime } = makeRuntime(
      { [PROGRAM_TOKEN_ENV]: TOKEN, [PROGRAM_SERVER_URL_ENV]: SERVER },
      calls,
    )
    await runtime.serverFetch('/api/attachment/abc.png')
    expect(calls[0]?.url).toBe(`${SERVER}/api/attachment/abc.png`)
    expect(calls[0]?.headers.get('authorization')).toBe(`Program ${TOKEN}`)
    expect(calls[0]?.headers.get('x-beecodeai-caller-session-id')).toBeNull()
  })

  it('缺少 server URL 时报 InvalidParams', async () => {
    const { runtime } = makeRuntime({ [PROGRAM_TOKEN_ENV]: TOKEN })
    await expect(runtime.serverApiCall('task/list', {})).rejects.toMatchObject({
      code: 'InvalidParams',
    })
  })

  it('依赖会话/daemon 的能力给 ProgramModeUnsupported', async () => {
    const { runtime } = makeRuntime({
      [PROGRAM_TOKEN_ENV]: TOKEN,
      [PROGRAM_SERVER_URL_ENV]: SERVER,
    })
    expect(() => runtime.requireTaskId()).toThrowError(/程序令牌模式/)
    expect(() => runtime.requireSessionId()).toThrowError(/程序令牌模式/)
    await expect(runtime.daemonApiCall('session/status', {})).rejects.toMatchObject({
      code: 'ProgramModeUnsupported',
    })
  })
})
