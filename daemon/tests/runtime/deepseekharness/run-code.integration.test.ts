import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import {
  createDeepSeekHarnessConnection,
  type DeepSeekHarnessConnection,
} from '../../../src/runtime/deepseekharness/client-connection'
import { materializeDeepSeekHarnessLaunch } from '../../../src/runtime/deepseekharness/config'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import {
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessTimeout,
} from '../../../src/runtime/deepseekharness/process-cleanup'
import { resolveDeepSeekHarnessProduct } from '../../../src/runtime/deepseekharness/version'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { getLoginEnvironment } from '../../../src/services/login-shell'

/**
 * Real-link regression for the PTC code runtime on dsh 0.2.0.
 *
 * After removing the obsolete `@deepseek-ai/dsh-code-runtime-worker-thread` insert,
 * `run_code` must still execute (the acp profile provides `ptc-runtime`), and the
 * adapter must project the v4 `tool/result` body into a non-empty normalized
 * `tool_result` (v4 moved `toolCallId`/`isError`/`content` onto `message`).
 */

// Engine resolution defaults to the deployment data root; set it before the
// top-level resolve so this real-dsh test is not silently skipped.
const dataDir = mkdtempSync(join(tmpdir(), 'beecodeai-dsh-run-code-'))
process.env.BEECODEAI_DIR = dataDir

const product = await resolveDeepSeekHarnessProduct().catch(() => undefined)
if (!product) console.warn('[deepseekharness run-code] skipped: dsh is not installed')

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

interface MockProvider {
  baseUrl: string
  requests: number
  close: () => Promise<void>
}

/**
 * dsh 0.2 的 run_code 按函数体执行，代码里的顶层 `return` 是结果；
 * 0.3 起改为程序体，顶层 return 会报 "Return statement is not allowed here"，
 * 改为最后一个表达式求值。
 */
function runCodeFixture(): string {
  const match = /(?:^|\s)v?(\d+)\.(\d+)\./u.exec(product?.version ?? '')
  const major = Number(match?.[1] ?? 0)
  const minor = Number(match?.[2] ?? 0)
  return major === 0 && minor < 3 ? 'return 40 + 2' : '40 + 2'
}

/** OpenAI-compatible SSE provider: first request asks for run_code, then replies with text. */
async function startRunCodeProvider(): Promise<MockProvider> {
  const state = { requests: 0 }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      state.requests += 1
      let parsed: { messages?: Array<{ role?: unknown }> } = {}
      try {
        parsed = JSON.parse(body) as typeof parsed
      } catch {
        parsed = {}
      }
      const afterTool = (parsed.messages ?? []).some((message) => message.role === 'tool')
      const chunks = afterTool
        ? [
            {
              id: 'c2',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [
                {
                  index: 0,
                  delta: { role: 'assistant', content: 'done' },
                  finish_reason: null,
                },
              ],
            },
            {
              id: 'c2',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            },
            {
              id: 'c2',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
          ]
        : [
            {
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: 0,
                        id: 'call_run',
                        type: 'function',
                        function: {
                          name: 'run_code',
                          arguments: JSON.stringify({
                            description: 'regression probe',
                            code: runCodeFixture(),
                          }),
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            },
            {
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
            },
            {
              id: 'c1',
              object: 'chat.completion.chunk',
              created: 0,
              model: 'mock',
              choices: [],
              usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
            },
          ]
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      for (const chunk of chunks) response.write(`data: ${JSON.stringify(chunk)}\n\n`)
      response.write('data: [DONE]\n\n')
      response.end()
    })
  })
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('mock provider failed to bind a loopback port')
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    get requests() {
      return state.requests
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

describe('DeepSeek Harness PTC run_code', () => {
  it.skipIf(!product)(
    'executes run_code and projects a non-empty v4 tool result',
    async () => {
      if (!product) return
      const provider = await startRunCodeProvider()
      let connection: DeepSeekHarnessConnection | undefined
      try {
        const launch = await materializeDeepSeekHarnessLaunch({
          taskId: 43712,
          sessionId: 9402,
          workerInstanceId: 'run-code-regression',
          workdir: process.cwd(),
          systemPrompt: 'probe',
          providerEnv: {
            OPENAI_API_KEY: 'mock-key',
            OPENAI_BASE_URL: provider.baseUrl,
            OPENAI_MODEL: 'mock',
          },
          modelApi: 'openai.chat',
          toolsMode: 'ptc',
        })
        const env = await getLoginEnvironment(process.cwd())
        connection = await createDeepSeekHarnessConnection({
          env,
          workdir: process.cwd(),
          product,
          patchPath: launch.patchPath,
          apiKey: 'mock-key',
        })
        const session = new DeepSeekHarnessRuntimeSession({
          sessionId: 1,
          runtimeSessionId: randomUUID(),
          client: connection.client,
          proc: connection.proc,
        })
        let resolveTurnEnd: () => void = () => undefined
        const turnEnd = new Promise<void>((resolve) => {
          resolveTurnEnd = resolve
        })
        const outputs: RuntimeOutput[] = []
        const drained = (async () => {
          try {
            for await (const output of session.messages()) {
              outputs.push(output)
              if ((output.raw as { type?: unknown } | undefined)?.type === 'turn/end') {
                resolveTurnEnd()
              }
            }
          } catch {
            // session closed
          }
        })()
        await session.prompt({ inputId: 'evt:1', text: 'call run_code' })
        await withDeepSeekHarnessTimeout(turnEnd, 'turn/end', 60_000)

        expect(provider.requests).toBe(2)
        const normalized = outputs.flatMap((output) => output.normalized) as Array<
          Record<string, any>
        >
        const toolResult = normalized
          .flatMap((message) =>
            Array.isArray(message.message?.content) ? message.message.content : [],
          )
          .find((block: Record<string, any>) => block.type === 'tool_result')
        expect(toolResult).toBeTruthy()
        const content = toolResult?.content as string | undefined
        expect(typeof content).toBe('string')
        expect((content ?? '').length).toBeGreaterThan(0)
        expect(toolResult?.is_error).toBe(false)

        await session.close().catch(() => undefined)
        await drained
      } finally {
        if (connection)
          await terminateDeepSeekHarnessProcess(connection.proc).catch(() => undefined)
        await provider.close()
      }
    },
    120_000,
  )
})
