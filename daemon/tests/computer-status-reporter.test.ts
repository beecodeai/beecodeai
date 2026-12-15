import { afterEach, describe, expect, it, vi } from 'vitest'
import { ComputerStatusReporter } from '../src/computer/status-reporter'
import { RpcError } from '../src/errors'

afterEach(() => vi.useRealTimers())

describe('ComputerStatusReporter', () => {
  it('sends ordered full snapshots and immediately trails changes made in flight', async () => {
    let status: 'idle' | 'turn_running' = 'idle'
    let resolveFirst!: (value: { status: 'acknowledged'; reportSeq: number }) => void
    const first = new Promise<{ status: 'acknowledged'; reportSeq: number }>((resolve) => {
      resolveFirst = resolve
    })
    const send = vi
      .fn()
      .mockImplementationOnce(() => first)
      .mockResolvedValueOnce({ status: 'acknowledged', reportSeq: 2 })
    const acknowledged = vi.fn()
    const reporter = new ComputerStatusReporter({
      snapshot: () => [
        { sessionId: 335153, lastStatus: status },
        { sessionId: 536641, lastStatus: 'ended' as const },
      ],
      send,
      sleep: async () => undefined,
      onAcknowledged: acknowledged,
    })

    reporter.start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    status = 'turn_running'
    reporter.changed()
    resolveFirst({ status: 'acknowledged', reportSeq: 1 })
    await reporter.waitForIdle()

    expect(send.mock.calls).toEqual([
      [
        {
          reportSeq: 1,
          sessions: [
            { sessionId: 335153, lastStatus: 'idle' },
            { sessionId: 536641, lastStatus: 'ended' },
          ],
        },
      ],
      [
        {
          reportSeq: 2,
          sessions: [
            { sessionId: 335153, lastStatus: 'turn_running' },
            { sessionId: 536641, lastStatus: 'ended' },
          ],
        },
      ],
    ])
    expect(acknowledged).toHaveBeenCalledTimes(2)
    await reporter.stop()
  })

  it('retries the same snapshot once after 100ms, then waits for another trigger', async () => {
    const sleeps: number[] = []
    const send = vi.fn(async () => {
      throw new Error('offline')
    })
    const reporter = new ComputerStatusReporter({
      snapshot: () => [{ sessionId: 335153, lastStatus: 'idle' as const }],
      send,
      sleep: async (ms) => {
        sleeps.push(ms)
      },
    })

    reporter.start()
    await reporter.waitForIdle()

    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[0][0]).toEqual(send.mock.calls[1][0])
    expect(sleeps).toEqual([100])
    await reporter.stop()
  })

  it('uses the same ordered reporting path for the 30 second heartbeat', async () => {
    vi.useFakeTimers()
    const send = vi.fn(async ({ reportSeq }: { reportSeq: number }) => ({
      status: 'acknowledged' as const,
      reportSeq,
    }))
    const reporter = new ComputerStatusReporter({
      snapshot: () => [],
      send,
      sleep: async () => undefined,
    })

    reporter.start()
    await vi.runAllTicks()
    await reporter.waitForIdle()
    await vi.advanceTimersByTimeAsync(30_000)
    await reporter.waitForIdle()

    expect(send.mock.calls.map(([report]) => report.reportSeq)).toEqual([1, 2])
    await reporter.stop()
  })

  it('stops reporting and drains when the Server fences this instance', async () => {
    const superseded = vi.fn(async () => undefined)
    const reporter = new ComputerStatusReporter({
      snapshot: () => [],
      send: async () => {
        throw new RpcError('DaemonInstanceSuperseded', 'stale instance')
      },
      sleep: async () => undefined,
      onSuperseded: superseded,
    })

    reporter.start()
    await reporter.waitForIdle()

    expect(superseded).toHaveBeenCalledOnce()
    reporter.changed()
    expect(superseded).toHaveBeenCalledOnce()
    await reporter.stop()
  })

  it('stops reporting and enters the deleted drain lane when the Server deletes the Computer', async () => {
    const deleted = vi.fn(async () => undefined)
    const reporter = new ComputerStatusReporter({
      snapshot: () => [],
      send: async () => {
        throw new RpcError('ComputerDeleted', 'deleted')
      },
      sleep: async () => undefined,
      onDeleted: deleted,
    })

    reporter.start()
    await reporter.waitForIdle()

    expect(deleted).toHaveBeenCalledOnce()
    reporter.changed()
    expect(deleted).toHaveBeenCalledOnce()
    await reporter.stop()
  })

  it('bounded stop returns even when an in-flight report never settles', async () => {
    let resolveSend!: (value: { status: 'acknowledged'; reportSeq: number }) => void
    const pending = new Promise<{ status: 'acknowledged'; reportSeq: number }>((resolve) => {
      resolveSend = resolve
    })
    const send = vi.fn(() => pending)
    const reporter = new ComputerStatusReporter({
      snapshot: () => [],
      send,
      sleep: async () => undefined,
    })

    reporter.start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))
    const started = Date.now()
    await reporter.stop({ timeoutMs: 20 })
    expect(Date.now() - started).toBeLessThan(1_000)
    resolveSend({ status: 'acknowledged', reportSeq: 1 })
  })
})

describe('ComputerStatusReporter runtime state self-heal', () => {
  it('ensures runtime state before every report and keeps reporting when it throws', async () => {
    const ensureRuntimeState = vi
      .fn()
      .mockImplementationOnce(() => {
        throw new Error('disk read-only')
      })
      .mockImplementation(() => undefined)
    const send = vi.fn().mockResolvedValue({ status: 'acknowledged', reportSeq: 1 })
    const reporter = new ComputerStatusReporter({
      snapshot: () => [],
      send,
      sleep: async () => undefined,
      ensureRuntimeState,
    })

    reporter.start()
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1))

    expect(ensureRuntimeState).toHaveBeenCalledTimes(1)
  })
})
