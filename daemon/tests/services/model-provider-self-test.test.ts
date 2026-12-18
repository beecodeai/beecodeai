import { createServer, type Server } from 'node:http'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { selfTestModelProvider } from '../../src/services/model-provider-self-test'

let upstream: Server
let baseUrl: string
let calls: Array<{ path: string; headers: Record<string, string | string[] | undefined> }>
let responder: (
  path: string,
) => { status?: number; body: unknown } | Promise<{ status?: number; body: unknown }>

function chatResponse() {
  return {
    id: 'c',
    object: 'chat.completion',
    created: 1,
    model: 'o',
    choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: '收到' } }],
    usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  }
}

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
    if (path === '/v1beta/models/gemini-4-hydrogen:generateContent')
      return { body: { candidates: [{ content: { parts: [{ text: '收到' }] } }] } }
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
    return { body: chatResponse() }
  }
  upstream = createServer(async (req, res) => {
    for await (const _chunk of req) {
      // consume request body
    }
    calls.push({ path: req.url ?? '', headers: req.headers })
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

describe('daemon Provider self-test', () => {
  it('runs the three SDK contracts with a fixed prompt and no retries', async () => {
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
      { modelApi: 'openai.chat', modelId: 'selected-model', status: 'success', reply: '收到' },
      { modelApi: 'openai.responses', modelId: 'selected-model', status: 'success', reply: '收到' },
    ])
    expect(calls.map(({ path }) => path)).toEqual([
      '/v1/messages',
      '/v1/chat/completions',
      '/v1/responses',
    ])
    expect(calls[0]!.headers['x-api-key']).toBe('shared-secret')
    expect(calls[1]!.headers.authorization).toBe('Bearer shared-secret')
  })

  it('calls the Gemini generateContent endpoint with the standard Gemini API key header', async () => {
    const result = await selfTestModelProvider({
      apiKey: 'gemini-secret',
      anthropicUrl: null,
      openaiUrl: null,
      geminiUrl: baseUrl,
      isSupportResponsesApi: false,
      modelId: 'gemini-4-hydrogen',
    })
    expect(result.results).toEqual([
      {
        modelApi: 'google.generative-ai',
        modelId: 'gemini-4-hydrogen',
        status: 'success',
        latencyMs: expect.any(Number),
        reply: '收到',
      },
    ])
    expect(calls.map(({ path }) => path)).toEqual([
      '/v1beta/models/gemini-4-hydrogen:generateContent',
    ])
    expect(calls[0]!.headers['x-goog-api-key']).toBe('gemini-secret')
  })

  it('applies one total deadline, performs no retry, and redacts the api key', async () => {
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
    expect(failed.results[0]!.error?.httpStatus).toBe(500)
    expect(failed.results[0]!.error?.rawResponse).toBe('{"error":{"message":"retry-me"}}')
    expect(requests).toBe(1)
  })

  it('returns no stack and truncates rawResponse to 4 KiB and message to 2 KiB', async () => {
    responder = () => ({
      status: 400,
      body: { error: { message: `${'m'.repeat(3000)} ${'r'.repeat(6000)}` } },
    })
    const result = await selfTestModelProvider({
      apiKey: 'shared-secret',
      anthropicUrl: null,
      openaiUrl: `${baseUrl}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    const error = result.results[0]!.error!
    expect(error.code).toBe('BadRequestError')
    expect(error).not.toHaveProperty('stack')
    expect(error.message.length).toBeLessThanOrEqual(2000 + '…（已截断）'.length)
    expect(error.message).toContain('已截断')
    expect(error.rawResponse?.length).toBeLessThanOrEqual(4000 + '…（已截断）'.length)
    expect(error.rawResponse).toContain('已截断')
    expect(JSON.stringify(result)).not.toContain('shared-secret')
  })

  it('fails explicitly when the upstream body exceeds the 1 MiB hard cap', async () => {
    responder = () => ({ body: { padding: 'x'.repeat(1024 * 1024 + 1) } })
    const result = await selfTestModelProvider({
      apiKey: 'k',
      anthropicUrl: null,
      openaiUrl: `${baseUrl}/v1`,
      isSupportResponsesApi: false,
      modelId: 'o',
    })
    const error = result.results[0]!.error!
    expect(error.code).toBe('SelfTestResponseTooLarge')
    expect(error.message).toContain('1 MiB')
  })
})
