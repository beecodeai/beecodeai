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
  responder = (path) => {
    if (path === '/v1/messages')
      return {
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
    if (path === '/v1/responses')
      return {
        body: {
          id: 'r',
          object: 'response',
          created_at: 1,
          status: 'completed',
          model: 'o',
          output: [
            {
              id: 'rm',
              type: 'message',
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: '收到', annotations: [] }],
            },
          ],
        },
      }
    return {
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
      apiKey: 'shared-secret',
      anthropicUrl: baseUrl,
      openaiUrl: `${baseUrl}/v1`,
      isSupportResponsesApi: true,
      modelId: 'selected-model[200k]',
    })
    expect(
      result.results.map(({ modelApi, modelId, status, reply }) => ({
        modelApi,
        modelId,
        status,
        reply,
      })),
    ).toEqual([
      {
        modelApi: 'anthropic.messages',
        modelId: 'selected-model',
        status: 'success',
        reply: '收到',
      },
      {
        modelApi: 'openai.chat',
        modelId: 'selected-model',
        status: 'success',
        reply: '收到',
      },
      {
        modelApi: 'openai.responses',
        modelId: 'selected-model',
        status: 'success',
        reply: '收到',
      },
    ])
    expect(calls.map(({ path }) => path)).toEqual([
      '/v1/messages',
      '/v1/chat/completions',
      '/v1/responses',
    ])
    expect(calls[0].body).toMatchObject({
      model: 'selected-model',
      messages: [{ role: 'user', content: '请只回复：收到' }],
    })
    expect(calls[1].body).toMatchObject({
      model: 'selected-model',
      messages: [{ role: 'user', content: '请只回复：收到' }],
    })
    expect(calls[2].body).toMatchObject({ model: 'selected-model', input: '请只回复：收到' })
    expect(calls[0].headers['x-api-key']).toBe('shared-secret')
    expect(calls[1].headers.authorization).toBe('Bearer shared-secret')
  })

  it('applies one total deadline and performs no SDK retry', async () => {
    let requests = 0
    responder = () => {
      requests++
      return { status: 500, body: { error: { message: 'retry-me' } } }
    }
    const failed = await selfTestModelProvider(
      {
        apiKey: 'secret',
        anthropicUrl: null,
        openaiUrl: `${baseUrl}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      },
      { timeoutMs: 500 },
    )
    expect(failed.results[0].error?.httpStatus).toBe(500)
    expect(failed.results[0].error?.rawResponse).toBe('{"error":{"message":"retry-me"}}')
    expect(requests).toBe(1)

    responder = async () => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return { body: {} }
    }
    const timed = await selfTestModelProvider(
      {
        apiKey: 'secret',
        anthropicUrl: null,
        openaiUrl: `${baseUrl}/v1`,
        isSupportResponsesApi: false,
        modelId: 'o',
      },
      { timeoutMs: 10 },
    )
    expect(timed.results[0].error?.message).toMatch(/timed out|aborted/i)
  })

  it('returns detailed raw upstream responses while removing the configured API key', async () => {
    responder = (path) =>
      path === '/v1/messages'
        ? { body: { content: null, leaked: 'anthropic-secret' } }
        : { status: 400, body: { error: { message: 'openai-secret upstream-private-body' } } }
    const result = await selfTestModelProvider({
      apiKey: 'shared-secret',
      anthropicUrl: baseUrl,
      openaiUrl: `${baseUrl}/v1`,
      isSupportResponsesApi: false,
      modelId: 'selected',
    })
    expect(result.results[0].error?.rawResponse).toContain('anthropic-secret')
    expect(result.results[1].error).toMatchObject({
      httpStatus: 400,
      rawResponse: '{"error":{"message":"openai-secret upstream-private-body"}}',
    })
    expect(result.results[1].error?.message).toContain('upstream-private-body')
    expect(JSON.stringify(result)).not.toContain('shared-secret')
  })
})
