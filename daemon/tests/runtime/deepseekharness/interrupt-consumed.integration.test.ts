import { randomUUID } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it, vi } from 'vitest'
import { startDeepSeekHarnessMockProvider } from '../../../scripts/deepseekharness-verify/assembly-probe'
import {
  createDeepSeekHarnessConnection,
  type DeepSeekHarnessClient,
} from '../../../src/runtime/deepseekharness/client-connection'
import { materializeDeepSeekHarnessLaunch } from '../../../src/runtime/deepseekharness/config'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import {
  DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS,
  terminateDeepSeekHarnessProcess,
  withDeepSeekHarnessTimeout,
} from '../../../src/runtime/deepseekharness/process-cleanup'
import { resolveDeepSeekHarnessProduct } from '../../../src/runtime/deepseekharness/version'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { getLoginEnvironment } from '../../../src/services/login-shell'

/**
 * Real-dsh regression for #43585 / #43462: `session/prompt` success means DSH
 * has already durably spliced the input (steer→next-step, queue→next-turn), so
 * the adapter must emit `InputConsumed` at acceptance even when DSH never
 * reports `user/message` / `input.consumed` (an interrupted or long-running
 * turn). Without the adapter-side receipt the old driver waited 120s and
 * failed the session.
 */

const PROBE_TIMEOUT_MS = 120_000
// Engine resolution defaults to the deployment data root; set it before the
// top-level resolve so this real-dsh test is not silently skipped.
const beecodeaiDir = mkdtempSync(join(tmpdir(), 'beecodeai-dsh-interrupt-'))
process.env.BEECODEAI_DIR = beecodeaiDir

const product = await resolveDeepSeekHarnessProduct().catch(() => undefined)
if (!product) console.warn('[deepseekharness interrupt-consumed] skipped: dsh is not installed')

afterAll(async () => {
  await rm(beecodeaiDir, { recursive: true, force: true })
})

function raw(outputs: RuntimeOutput[]): Array<Record<string, unknown>> {
  return outputs.map((output) => output.raw as Record<string, unknown>)
}

/**
 * Create the DSH session before the first prompt, mirroring
 * `createDeepSeekHarnessWorkerSession`. `session/prompt` lazily creates the agent
 * as a fallback, but that cold path takes seconds and must not be charged to the
 * 2s control-plane request timeout.
 */
async function createSession(client: DeepSeekHarnessClient, sessionId: string): Promise<void> {
  await withDeepSeekHarnessTimeout(
    client.request('session/create', { sessionId }),
    'session/create',
    DEEPSEEK_HARNESS_SESSION_TIMEOUT_MS,
  )
}

describe('DeepSeek Harness input consumption', () => {
  it.skipIf(!product)(
    'consumes a queued input at acceptance even when the runtime never reports input.consumed (#43462)',
    async () => {
      const provider = await startDeepSeekHarnessMockProvider()
      const workdir = process.cwd()
      const connection = await createDeepSeekHarnessConnection({
        env: await getLoginEnvironment(workdir),
        workdir,
        executable: product!.executable,
        nodeExecutable: product!.nodeExecutable,
        patchPath: (
          await materializeDeepSeekHarnessLaunch({
            taskId: 43462,
            sessionId: 1,
            workerInstanceId: 'interrupt-consumed',
            workdir,
            systemPrompt: 'Reply with the single word ok.',
            providerEnv: {
              OPENAI_API_KEY: 'mock-key',
              OPENAI_BASE_URL: provider.baseUrl,
              OPENAI_MODEL: 'mock-model',
            },
            modelApi: 'openai.chat',
          })
        ).patchPath,
        apiKey: 'mock-key',
      })
      // Reproduce the aborted-turn race: DSH never emits `user/message` before
      // the turn is cancelled, so the app plugin never reports consumption.
      const client = {
        request: (method: string, params: Record<string, unknown>) =>
          connection.client.request(method, params),
        onNotification(handler: (notification: { method?: string }) => void) {
          connection.client.onNotification((notification) => {
            if (notification.method === 'input.consumed') return
            handler(notification)
          })
        },
        onClose(handler: (error?: Error) => void) {
          connection.client.onClose(handler)
        },
      }
      const runtimeSessionId = randomUUID()
      await createSession(connection.client, runtimeSessionId)
      const session = new DeepSeekHarnessRuntimeSession({
        sessionId: 1,
        runtimeSessionId,
        client: client as never,
        proc: connection.proc,
      })
      const outputs: RuntimeOutput[] = []
      const done = (async () => {
        for await (const output of session.messages()) outputs.push(output)
      })().catch((error) => error)
      try {
        await expect(session.prompt({ inputId: 'evt:1', text: 'Reply ok.' })).resolves.toEqual({
          disposition: 'accepted',
        })
        await vi.waitFor(
          () => {
            expect(raw(outputs)).toContainEqual(
              expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:1' }),
            )
          },
          { timeout: 30_000 },
        )
        await session.close()
      } finally {
        try {
          await connection.client.request('shutdown', {})
        } catch {
          // already shut down by session.close()
        }
        await terminateDeepSeekHarnessProcess(connection.proc)
        await provider.close()
      }
      await done
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'collects an aborted terminal when DSH cancel skips turn/end',
    async () => {
      const provider = await startDeepSeekHarnessMockProvider()
      const workdir = process.cwd()
      const connection = await createDeepSeekHarnessConnection({
        env: await getLoginEnvironment(workdir),
        workdir,
        executable: product!.executable,
        nodeExecutable: product!.nodeExecutable,
        patchPath: (
          await materializeDeepSeekHarnessLaunch({
            taskId: 43462,
            sessionId: 2,
            workerInstanceId: 'interrupt-skipped-turn-end',
            workdir,
            systemPrompt: 'Reply with the single word ok.',
            providerEnv: {
              OPENAI_API_KEY: 'mock-key',
              OPENAI_BASE_URL: provider.baseUrl,
              OPENAI_MODEL: 'mock-model',
            },
            modelApi: 'openai.chat',
          })
        ).patchPath,
        apiKey: 'mock-key',
      })
      // Reproduce DSH aborting a step without appending `turn/end`: the adapter
      // must collect the cancelled turn instead of waiting out the settle
      // timeout and failing the session.
      const client = {
        request: (method: string, params: Record<string, unknown>) =>
          connection.client.request(method, params),
        onNotification(
          handler: (notification: {
            method?: string
            params?: { event?: { type?: string } }
          }) => void,
        ) {
          connection.client.onNotification((notification) => {
            if (
              notification.method === 'session.event' &&
              notification.params?.event?.type === 'turn/end'
            ) {
              return
            }
            handler(notification)
          })
        },
        onClose(handler: (error?: Error) => void) {
          connection.client.onClose(handler)
        },
      }
      const runtimeSessionId = randomUUID()
      await createSession(connection.client, runtimeSessionId)
      const session = new DeepSeekHarnessRuntimeSession({
        sessionId: 2,
        runtimeSessionId,
        client: client as never,
        proc: connection.proc,
      })
      const outputs: RuntimeOutput[] = []
      const done = (async () => {
        for await (const output of session.messages()) outputs.push(output)
      })().catch((error) => error)
      try {
        await session.prompt({ inputId: 'evt:1', text: 'Reply ok.' })
        await vi.waitFor(
          () => {
            expect(raw(outputs)).toContainEqual(expect.objectContaining({ type: 'TurnStarted' }))
          },
          { timeout: 30_000 },
        )
        await expect(session.interrupt()).resolves.toEqual({ settled: true })
        expect(
          outputs
            .flatMap((output) => output.normalized)
            .some(
              (message) =>
                (message as { terminal_reason?: string }).terminal_reason === 'aborted_streaming',
            ),
        ).toBe(true)
        await session.close()
      } finally {
        try {
          await connection.client.request('shutdown', {})
        } catch {
          // already shut down by session.close()
        }
        await terminateDeepSeekHarnessProcess(connection.proc)
        await provider.close()
      }
      await done
    },
    PROBE_TIMEOUT_MS,
  )

  it.skipIf(!product)(
    'consumes a steered input at acceptance while the turn is still running (#43585)',
    async () => {
      const provider = await startDeepSeekHarnessMockProvider('ok', { delayMs: 8_000 })
      const workdir = process.cwd()
      const connection = await createDeepSeekHarnessConnection({
        env: await getLoginEnvironment(workdir),
        workdir,
        executable: product!.executable,
        nodeExecutable: product!.nodeExecutable,
        patchPath: (
          await materializeDeepSeekHarnessLaunch({
            taskId: 43585,
            sessionId: 3,
            workerInstanceId: 'steer-acceptance',
            workdir,
            systemPrompt: 'Reply with the single word ok.',
            providerEnv: {
              OPENAI_API_KEY: 'mock-key',
              OPENAI_BASE_URL: provider.baseUrl,
              OPENAI_MODEL: 'mock-model',
            },
            modelApi: 'openai.chat',
          })
        ).patchPath,
        apiKey: 'mock-key',
      })
      // Drop the plugin's input.consumed notifications: the receipt must come
      // from the adapter accepting session/prompt, not from a later user/message.
      const client = {
        request: (method: string, params: Record<string, unknown>) =>
          connection.client.request(method, params),
        onNotification(handler: (notification: { method?: string }) => void) {
          connection.client.onNotification((notification) => {
            if (notification.method === 'input.consumed') return
            handler(notification)
          })
        },
        onClose(handler: (error?: Error) => void) {
          connection.client.onClose(handler)
        },
      }
      const runtimeSessionId = randomUUID()
      await createSession(connection.client, runtimeSessionId)
      const session = new DeepSeekHarnessRuntimeSession({
        sessionId: 3,
        runtimeSessionId,
        client: client as never,
        proc: connection.proc,
      })
      const outputs: RuntimeOutput[] = []
      const done = (async () => {
        for await (const output of session.messages()) outputs.push(output)
      })().catch((error) => error)
      try {
        await session.prompt({ inputId: 'evt:1', text: 'Reply ok.' })
        // The first turn starts while the mock provider holds the request, so the
        // next evt: input is delivered as steer.
        await vi.waitFor(
          () => {
            expect(raw(outputs)).toContainEqual(expect.objectContaining({ type: 'TurnStarted' }))
          },
          { timeout: 30_000 },
        )
        await session.prompt({ inputId: 'evt:2', text: 'steer while running' })
        await vi.waitFor(
          () => {
            expect(raw(outputs)).toContainEqual(
              expect.objectContaining({ type: 'InputConsumed', inputId: 'evt:2' }),
            )
          },
          { timeout: 5_000 },
        )
        await session.close()
      } finally {
        try {
          await connection.client.request('shutdown', {})
        } catch {
          // already shut down by session.close()
        }
        await terminateDeepSeekHarnessProcess(connection.proc)
        await provider.close()
      }
      await done
    },
    PROBE_TIMEOUT_MS,
  )
})
