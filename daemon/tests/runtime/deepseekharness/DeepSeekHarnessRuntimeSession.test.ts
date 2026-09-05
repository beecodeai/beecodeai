import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { DeepSeekHarnessSessionUpdateHandler } from '../../../src/runtime/deepseekharness/client-connection'
import { DeepSeekHarnessRuntimeSession } from '../../../src/runtime/deepseekharness/DeepSeekHarnessRuntimeSession'
import type { RuntimeOutput } from '../../../src/runtime/interface'

function makeSession(
  overrides: {
    prompt?: ReturnType<typeof vi.fn>
    cancel?: ReturnType<typeof vi.fn>
    closeSession?: ReturnType<typeof vi.fn>
  } = {},
) {
  let updateHandler: DeepSeekHarnessSessionUpdateHandler = () => undefined
  const proc = new EventEmitter() as EventEmitter & {
    exitCode: number | null
    signalCode: NodeJS.Signals | null
    stdin: { destroy: ReturnType<typeof vi.fn> }
    kill: ReturnType<typeof vi.fn>
  }
  proc.exitCode = null
  proc.signalCode = null
  proc.stdin = { destroy: vi.fn() }
  proc.kill = vi.fn(() => {
    proc.exitCode = 0
    proc.emit('exit', 0, null)
    return true
  })
  const conn = {
    prompt: overrides.prompt ?? vi.fn().mockResolvedValue({ stopReason: 'end_turn' }),
    cancel: overrides.cancel ?? vi.fn().mockResolvedValue(undefined),
    closeSession: overrides.closeSession ?? vi.fn().mockResolvedValue(undefined),
    signal: new AbortController().signal,
  }
  let permissionFailure: Error | undefined
  const session = new DeepSeekHarnessRuntimeSession({
    sessionId: 43174,
    runtimeSessionId: 'native-session',
    conn: conn as never,
    proc: proc as never,
    onUpdate(handler) {
      updateHandler = handler
    },
    takePermissionFailure() {
      const result = permissionFailure
      permissionFailure = undefined
      return result
    },
  })
  return {
    session,
    conn,
    proc,
    emitUpdate(update: Record<string, unknown>) {
      updateHandler(update)
    },
    setPermissionFailure(error: Error) {
      permissionFailure = error
    },
  }
}

describe('DeepSeekHarnessRuntimeSession', () => {
  it('projects one complete turn and context usage', async () => {
    let emitUpdate: (update: Record<string, unknown>) => void = () => undefined
    const fixture = makeSession({
      prompt: vi.fn().mockImplementation(async () => {
        emitUpdate({
          sessionUpdate: 'agent_thought_chunk',
          content: { type: 'text', text: 'thinking' },
        })
        emitUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: 'answer' },
        })
        emitUpdate({ sessionUpdate: 'usage_update', used: 250, size: 1_000_000 })
        return { stopReason: 'end_turn' }
      }),
    })
    emitUpdate = fixture.emitUpdate
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ text: 'hello' })
    await vi.waitFor(() =>
      expect(
        outputs
          .flatMap((output) => output.normalized)
          .filter((message) => message.type === 'result'),
      ).toHaveLength(1),
    )
    await expect(fixture.session.getContextUsage()).resolves.toMatchObject({
      status: 'available',
      usage: { totalTokens: 250, maxTokens: 1_000_000 },
    })
    await fixture.session.close()
    await consumer

    expect(JSON.stringify(outputs)).toContain('thinking')
    expect(JSON.stringify(outputs)).toContain('answer')
    expect(fixture.conn.closeSession).toHaveBeenCalledWith({ sessionId: 'native-session' })
  })

  it('turns an unexpected permission request into an error terminal', async () => {
    const fixture = makeSession({
      prompt: vi.fn().mockImplementation(async () => {
        fixture.setPermissionFailure(new Error('unexpected permission request'))
        return { stopReason: 'end_turn' }
      }),
    })
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ text: 'write file' })
    await vi.waitFor(() =>
      expect(JSON.stringify(outputs)).toContain('unexpected permission request'),
    )
    await fixture.session.close()
    await consumer
  })

  it('waits for prompt cancellation and permits a later turn', async () => {
    let resolveFirst!: (value: { stopReason: string }) => void
    const prompt = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ stopReason: string }>((resolve) => {
            resolveFirst = resolve
          }),
      )
      .mockResolvedValueOnce({ stopReason: 'end_turn' })
    const cancel = vi.fn().mockImplementation(async () => {
      resolveFirst({ stopReason: 'cancelled' })
    })
    const fixture = makeSession({ prompt, cancel })
    const outputs: RuntimeOutput[] = []
    const consumer = (async () => {
      for await (const output of fixture.session.messages()) outputs.push(output)
    })()

    await fixture.session.prompt({ text: 'long task' })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(1))
    await fixture.session.interrupt()
    await vi.waitFor(() => expect(JSON.stringify(outputs)).toContain('interrupted'))
    await expect(fixture.session.prompt({ text: 'continue' })).resolves.toEqual({
      disposition: 'started-turn',
    })
    await vi.waitFor(() => expect(prompt).toHaveBeenCalledTimes(2))
    await fixture.session.close()
    await consumer
  })
})
