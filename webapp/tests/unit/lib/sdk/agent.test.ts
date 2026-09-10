import { describe, expect, it, vi } from 'vitest'
import { HttpClient } from '@/lib/sdk/http-transport.js'
import { AgentModule } from '@/lib/sdk/modules/agent.js'

const silentLogger = {
  trace: () => undefined,
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

describe('AgentModule', () => {
  it('maps the copy source to the Server id field', async () => {
    const post = vi.fn().mockResolvedValue({})
    const agent = new AgentModule({ post } as never)

    await agent.copy({ sourceAgentId: 7, name: 'Copy', computerId: 3 })

    expect(post).toHaveBeenCalledWith('agent/copy', { id: 7, name: 'Copy', computerId: 3 })
  })

  it('preserves code, message and data of a non-2xx RuntimeUnavailable self-test failure', async () => {
    const body = {
      code: 'RuntimeUnavailable',
      message: 'Agent self-test failed: DeepSeek Harness is unavailable',
      data: {
        runtimeError: {
          code: 'RUNTIME_WORKER_START_FAILED',
          message: 'DeepSeek Harness is unavailable',
        },
      },
    }
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify(body), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
    )
    vi.stubGlobal('fetch', fetchImpl)
    try {
      const http = new HttpClient({
        baseUrl: 'http://server.test',
        logger: silentLogger,
        timeoutMs: 1_000,
      })
      const agent = new AgentModule(http)
      await expect(agent.selfTest({ id: 1 })).rejects.toMatchObject(body)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
