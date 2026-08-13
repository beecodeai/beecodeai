import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { selfTestModelProvider } from '../../src/model-provider-self-test.js'

let upstream: Server
let baseUrl: string
let calls: Array<{
  path: string
  headers: Record<string, string | string[] | undefined>
  body: Record<string, unknown>
}>
let responder: (
  path: string,
) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>

beforeEach(async () => {
  calls = []
  responder = (path) =>
    path === '/v1/messages'
      ? {
          body: {
            id: 'm',
            type: 'message',
            role: 'assistant',
            model: 'a',
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 1, output_tokens: 1 },
            content: [{ type: 'text', text: '收到' }],
          },
        }
      : {
          body: {
            id: 'c',
            object: 'chat.completion',
            created: 1,
            model: 'o',
            choices: [
              { index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到' } },
            ],
            usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
          },
        }
  upstream = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    calls.push({
      path: req.url ?? '',
      headers: req.headers,
      body: JSON.parse(Buffer.concat(chunks).toString() || '{}'),
    })
    const result = await responder(req.url ?? '')
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(result.body))
  })
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  if (!address || typeof address === 'string') throw new Error('upstream address')
  baseUrl = `http://127.0.0.1:${address.port}`
})
afterEach(async () => new Promise<void>((resolve) => upstream.close(() => resolve())))

describe('Server-owned Provider self-test', () => {
  it('uses official SDK request contracts, fixed prompt, no retries, and semantic replies', async () => {
    const result = await selfTestModelProvider({
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_MODEL: 'claude-test[200k]',
      OPENAI_BASE_URL: `${baseUrl}/v1`,
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_MODEL: 'gpt-test',
    })
    expect(
      result.results.map(({ protocol, model, status, reply }) => ({
        protocol,
        model,
        status,
        reply,
      })),
    ).toEqual([
      { protocol: 'anthropic', model: 'claude-test', status: 'success', reply: '收到' },
      { protocol: 'openai', model: 'gpt-test', status: 'success', reply: '收到' },
    ])
    expect(calls.map(({ path }) => path)).toEqual(['/v1/messages', '/v1/chat/completions'])
    expect(calls[0].body).toMatchObject({
      model: 'claude-test',
      messages: [{ role: 'user', content: '请只回复：收到' }],
    })
    expect(calls[1].body).toMatchObject({
      model: 'gpt-test',
      messages: [{ role: 'user', content: '请只回复：收到' }],
    })
    expect(calls[0].headers['x-api-key']).toBe('anthropic-secret')
    expect(calls[1].headers.authorization).toBe('Bearer openai-secret')
  })

  it('applies one total deadline and performs no SDK retry', async () => {
    let requests = 0
    responder = () => {
      requests++
      return { status: 500, body: { error: { message: 'retry-me' } } }
    }
    const failed = await selfTestModelProvider(
      { OPENAI_BASE_URL: `${baseUrl}/v1`, OPENAI_API_KEY: 'secret', OPENAI_MODEL: 'o' },
      { timeoutMs: 500 },
    )
    expect(failed.results[0].error?.code).toBe('UpstreamError')
    expect(requests).toBe(1)

    responder = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { body: {} }
    }
    const timed = await selfTestModelProvider(
      { OPENAI_BASE_URL: `${baseUrl}/v1`, OPENAI_API_KEY: 'secret', OPENAI_MODEL: 'o' },
      { timeoutMs: 10 },
    )
    expect(timed.results[0].error?.code).toBe('Timeout')
  })

  it('classifies malformed and upstream responses without exposing secrets or raw bodies', async () => {
    responder = (path) =>
      path === '/v1/messages'
        ? { body: { content: null, leaked: 'anthropic-secret' } }
        : { status: 400, body: { error: { message: 'openai-secret upstream-private-body' } } }
    const result = await selfTestModelProvider({
      ANTHROPIC_BASE_URL: baseUrl,
      ANTHROPIC_AUTH_TOKEN: 'anthropic-secret',
      ANTHROPIC_MODEL: 'a',
      OPENAI_BASE_URL: `${baseUrl}/v1`,
      OPENAI_API_KEY: 'openai-secret',
      OPENAI_MODEL: 'o',
    })
    expect(result.results[0].error?.code).toBe('InvalidResponse')
    expect(result.results[1].error?.code).toBe('UpstreamError')
    expect(JSON.stringify(result)).not.toContain('anthropic-secret')
    expect(JSON.stringify(result)).not.toContain('openai-secret')
    expect(JSON.stringify(result)).not.toContain('upstream-private-body')
  })
})
