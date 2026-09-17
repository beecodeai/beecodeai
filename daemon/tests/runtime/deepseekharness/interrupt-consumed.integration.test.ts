import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { startDeepSeekHarnessMockProvider } from '../../../scripts/deepseekharness-verify/assembly-probe'
import { createDeepSeekHarnessConnection } from '../../../src/runtime/deepseekharness/client-connection'
import { materializeDeepSeekHarnessLaunch } from '../../../src/runtime/deepseekharness/config'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import { terminateDeepSeekHarnessProcess } from '../../../src/runtime/deepseekharness/process-cleanup'
import { resolveDeepSeekHarnessProduct } from '../../../src/runtime/deepseekharness/version'
import type { RuntimeOutput } from '../../../src/runtime/interface'
import { getLoginEnvironment } from '../../../src/services/login-shell'

/**
 * Real-dsh regression for #43462: a `queue` input must produce `InputConsumed`
 * when its turn starts, not only when DSH reports `user/message`. The mock
 * provider is real DSH's model backend; the app plugin's `input.consumed`
 * notifications are dropped to reproduce an interrupted turn that never
 * reaches the first user message. Without the adapter-side receipt the driver
 * waits 120s and fails the session.
 */

const PROBE_TIMEOUT_MS = 120_000
const product = await resolveDeepSeekHarnessProduct().catch(() => undefined)
if (!product) console.warn('[deepseekharness interrupt-consumed] skipped: dsh is not installed')

let beecodeaiDir: string | undefined
beforeAll(async () => {
  beecodeaiDir = await mkdtemp(join(tmpdir(), 'beecodeai-dsh-interrupt-'))
  process.env.BEECODEAI_DIR = beecodeaiDir
})
afterAll(async () => {
  if (beecodeaiDir) await rm(beecodeaiDir, { recursive: true, force: true })
})

function raw(outputs: RuntimeOutput[]): Array<Record<string, unknown>> {
  return outputs.map((output) => output.raw as Record<string, unknown>)
}

describe('DeepSeek Harness input consumption', () => {
  it.skipIf(!product)(
    'consumes a queued input at turn/start even when the runtime never reports input.consumed (#43462)',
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
      const session = new DeepSeekHarnessRuntimeSession({
        sessionId: 1,
        runtimeSessionId: randomUUID(),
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
      const session = new DeepSeekHarnessRuntimeSession({
        sessionId: 2,
        runtimeSessionId: randomUUID(),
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
        await expect(session.interrupt()).resolves.toBeUndefined()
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
})
