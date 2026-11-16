import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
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
import { getLoginEnvironment } from '../../../src/services/login-shell'

/**
 * Real-link regression for switching the model of an existing session.
 *
 * DSH records the model each session last requested and prefers that record over
 * AgentOptions on resume. The daemon's launch patch only declares the Agent's
 * current model, so a session created with model-a fails every turn after the
 * Agent moves to model-b (pi-ai UNKNOWN_MODEL model-a). The app plugin must
 * sync the session selection with agent.model.select() before step preparation.
 *
 * The second case covers builtin mode (no explicit provider/model): DSH 0.2.2
 * requires a model selection before step preparation, so the request-time
 * bridge alone cannot start a fresh session.
 */

const dataDir = mkdtempSync(join(tmpdir(), 'beecodeai-dsh-model-switch-'))
process.env.BEECODEAI_DIR = dataDir

const product = await resolveDeepSeekHarnessProduct().catch(() => undefined)
if (!product) console.warn('[deepseekharness model-switch] skipped: dsh is not installed')

afterAll(async () => {
  await rm(dataDir, { recursive: true, force: true })
})

interface MockProvider {
  baseUrl: string
  models: string[]
  close: () => Promise<void>
}

/** OpenAI-compatible SSE provider that records the model of every request. */
async function startMockProvider(): Promise<MockProvider> {
  const models: string[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => (body += chunk))
    request.on('end', () => {
      let model = 'mock'
      try {
        const parsed = JSON.parse(body) as { model?: unknown }
        if (typeof parsed.model === 'string') model = parsed.model
      } catch {
        // Ignore malformed probe bodies; the assertion will surface the request.
      }
      models.push(model)
      const chunk = (delta: Record<string, unknown>, finishReason: string | null) =>
        JSON.stringify({
          id: 'chatcmpl-mock',
          object: 'chat.completion.chunk',
          created: 0,
          model,
          choices: [{ index: 0, delta, finish_reason: finishReason }],
        })
      response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      response.write(`data: ${chunk({ role: 'assistant', content: 'ok' }, null)}\n\n`)
      response.write(`data: ${chunk({}, 'stop')}\n\n`)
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
    models,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()))
      }),
  }
}

interface TurnResult {
  reasons: unknown[]
  contexts: Array<{ provider?: string; model?: string; contextWindow?: number }>
}

async function runTurn(options: {
  connection: DeepSeekHarnessConnection
  runtimeSessionId: string
  inputId: string
  text: string
}): Promise<TurnResult> {
  const session = new DeepSeekHarnessRuntimeSession({
    sessionId: 1,
    runtimeSessionId: options.runtimeSessionId,
    client: options.connection.client,
    proc: options.connection.proc,
  })
  const result: TurnResult = { reasons: [], contexts: [] }
  let resolveTurnEnd: () => void = () => undefined
  const turnEnd = new Promise<void>((resolve) => {
    resolveTurnEnd = resolve
  })
  const drained = (async () => {
    try {
      for await (const output of session.messages()) {
        const raw = output.raw as
          | {
              type?: unknown
              data?: {
                reason?: unknown
                provider?: unknown
                model?: unknown
                contextWindow?: unknown
              }
            }
          | undefined
        if (raw?.type === 'turn/end') {
          result.reasons.push(raw.data?.reason)
          resolveTurnEnd()
        }
        if (raw?.type === 'request/context' && raw.data !== undefined) {
          result.contexts.push({
            provider: typeof raw.data.provider === 'string' ? raw.data.provider : undefined,
            model: typeof raw.data.model === 'string' ? raw.data.model : undefined,
            contextWindow:
              typeof raw.data.contextWindow === 'number' ? raw.data.contextWindow : undefined,
          })
        }
      }
    } catch {
      // Session closed or process died; the terminal reason already tells the story.
    }
  })()
  await session.prompt({ inputId: options.inputId, text: options.text })
  await withDeepSeekHarnessTimeout(turnEnd, 'turn/end', 60_000)
  await session.close().catch(() => undefined)
  await drained
  return result
}

function turnKind(reason: unknown): string | undefined {
  if (reason === null || typeof reason !== 'object') return undefined
  const kind = (reason as { kind?: unknown }).kind
  return typeof kind === 'string' ? kind : undefined
}

function turnMessage(reason: unknown): string {
  if (reason === null || typeof reason !== 'object') return ''
  const error = (reason as { error?: unknown }).error
  if (error !== null && typeof error === 'object') {
    const message = (error as { message?: unknown }).message
    if (typeof message === 'string') return message
  }
  return ''
}

async function openConnection(options: {
  patchPath: string
  workdir: string
  initialize: Record<string, unknown>
  apiKey: string
}): Promise<DeepSeekHarnessConnection> {
  if (!product) throw new Error('dsh is not installed')
  const env = await getLoginEnvironment(options.workdir)
  return createDeepSeekHarnessConnection({
    env,
    workdir: options.workdir,
    product,
    patchPath: options.patchPath,
    apiKey: options.apiKey,
    initialize: options.initialize,
  })
}

async function closeConnection(connection: DeepSeekHarnessConnection | undefined): Promise<void> {
  if (!connection) return
  await terminateDeepSeekHarnessProcess(connection.proc).catch(() => undefined)
}

/**
 * Builtin mode uses DSH's own default model. Tests cannot rely on the developer's
 * profile credentials, so the default model and its pi-ai route are injected into
 * the materialized patch instead.
 */
function writeBuiltinPatch(options: {
  launchPatchPath: string
  model: string
  baseUrl: string
}): string {
  const rows = JSON.parse(readFileSync(options.launchPatchPath, 'utf8')) as Array<
    Record<string, unknown>
  >
  rows.push(
    { id: 'agent-default-model', config: { provider: 'beecodeai-runtime', model: options.model } },
    {
      id: 'llm-pi-ai',
      config: {
        providers: {
          'beecodeai-runtime': {
            apiKeyEnv: 'DSH_BEECODEAI_API_KEY',
            api: 'openai-completions',
            baseURL: options.baseUrl,
            defaultContextWindow: 262_144,
            defaultInput: ['text', 'image'],
            models: [
              { id: options.model, contextWindow: 1_000_000, inputModalities: ['text', 'image'] },
            ],
          },
        },
      },
    },
  )
  const path = `${options.launchPatchPath}.builtin-${options.model}.json`
  writeFileSync(path, JSON.stringify(rows), 'utf8')
  return path
}

describe('DeepSeek Harness model switch', () => {
  it.skipIf(!product)(
    "resumes a session with the Agent's new model instead of the recorded one",
    async () => {
      if (!product) return
      const provider = await startMockProvider()
      const workdir = join(dataDir, 'explicit-workdir')
      mkdirSync(workdir, { recursive: true })
      const runtimeSessionId = randomUUID()
      const modelA = 'model-a'
      const modelB = 'model-b'
      let first: DeepSeekHarnessConnection | undefined
      let second: DeepSeekHarnessConnection | undefined
      try {
        const launchA = await materializeDeepSeekHarnessLaunch({
          taskId: 44934,
          sessionId: 1,
          workerInstanceId: 'explicit-a',
          workdir,
          systemPrompt: 'probe',
          providerEnv: {
            OPENAI_API_KEY: 'mock-key',
            OPENAI_BASE_URL: provider.baseUrl,
            OPENAI_MODEL: modelA,
          },
          modelApi: 'openai.chat',
          toolsMode: 'ptc',
        })
        first = await openConnection({
          patchPath: launchA.patchPath,
          workdir,
          apiKey: 'mock-key',
          initialize: { provider: 'beecodeai-runtime', model: modelA, cwd: workdir },
        })
        const firstTurn = await runTurn({
          connection: first,
          runtimeSessionId,
          inputId: 'explicit:1',
          text: 'first',
        })
        expect(turnKind(firstTurn.reasons[0])).toBe('completed')

        const launchB = await materializeDeepSeekHarnessLaunch({
          taskId: 44934,
          sessionId: 1,
          workerInstanceId: 'explicit-b',
          workdir,
          systemPrompt: 'probe',
          providerEnv: {
            OPENAI_API_KEY: 'mock-key',
            OPENAI_BASE_URL: provider.baseUrl,
            OPENAI_MODEL: modelB,
          },
          modelApi: 'openai.chat',
          toolsMode: 'ptc',
        })
        second = await openConnection({
          patchPath: launchB.patchPath,
          workdir,
          apiKey: 'mock-key',
          initialize: { provider: 'beecodeai-runtime', model: modelB, cwd: workdir },
        })
        const secondTurn = await runTurn({
          connection: second,
          runtimeSessionId,
          inputId: 'explicit:2',
          text: 'second',
        })
        expect(
          turnKind(secondTurn.reasons[0]),
          `resumed turn failed: ${turnMessage(secondTurn.reasons[0])}`,
        ).toBe('completed')
        expect(provider.models[0]).toBe(modelA)
        expect(provider.models.at(-1)).toBe(modelB)
        expect(secondTurn.contexts.at(-1)?.model).toBe(modelB)
      } finally {
        await closeConnection(first)
        await closeConnection(second)
        await provider.close()
      }
    },
    120_000,
  )

  it.skipIf(!product)(
    'starts and resumes builtin-mode sessions with the DSH default model',
    async () => {
      if (!product) return
      const provider = await startMockProvider()
      const workdir = join(dataDir, 'builtin-workdir')
      mkdirSync(workdir, { recursive: true })
      const runtimeSessionId = randomUUID()
      const modelA = 'model-a'
      const modelB = 'model-b'
      let first: DeepSeekHarnessConnection | undefined
      let second: DeepSeekHarnessConnection | undefined
      try {
        const launchA = await materializeDeepSeekHarnessLaunch({
          taskId: 44934,
          sessionId: 2,
          workerInstanceId: 'builtin-a',
          workdir,
          systemPrompt: 'probe',
          providerEnv: {},
          toolsMode: 'ptc',
        })
        first = await openConnection({
          patchPath: writeBuiltinPatch({
            launchPatchPath: launchA.patchPath,
            model: modelA,
            baseUrl: provider.baseUrl,
          }),
          workdir,
          apiKey: 'mock-key',
          initialize: { cwd: workdir },
        })
        const firstTurn = await runTurn({
          connection: first,
          runtimeSessionId,
          inputId: 'builtin:1',
          text: 'first',
        })
        expect(
          turnKind(firstTurn.reasons[0]),
          `builtin turn failed: ${turnMessage(firstTurn.reasons[0])}`,
        ).toBe('completed')

        const launchB = await materializeDeepSeekHarnessLaunch({
          taskId: 44934,
          sessionId: 2,
          workerInstanceId: 'builtin-b',
          workdir,
          systemPrompt: 'probe',
          providerEnv: {},
          toolsMode: 'ptc',
        })
        second = await openConnection({
          patchPath: writeBuiltinPatch({
            launchPatchPath: launchB.patchPath,
            model: modelB,
            baseUrl: provider.baseUrl,
          }),
          workdir,
          apiKey: 'mock-key',
          initialize: { cwd: workdir },
        })
        const secondTurn = await runTurn({
          connection: second,
          runtimeSessionId,
          inputId: 'builtin:2',
          text: 'second',
        })
        expect(
          turnKind(secondTurn.reasons[0]),
          `resumed builtin turn failed: ${turnMessage(secondTurn.reasons[0])}`,
        ).toBe('completed')
        expect(provider.models[0]).toBe(modelA)
        expect(provider.models.at(-1)).toBe(modelB)
        expect(secondTurn.contexts.at(-1)?.model).toBe(modelB)
      } finally {
        await closeConnection(first)
        await closeConnection(second)
        await provider.close()
      }
    },
    120_000,
  )
})
