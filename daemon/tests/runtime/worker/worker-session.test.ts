import { describe, expect, it, vi } from 'vitest'
import { WorkerSession } from '../../../src/runtime/worker/worker-session'

describe('WorkerSession', () => {
  it('durably writes the user prompt before invoking Pi and returns Pi acceptance unchanged', async () => {
    const order: string[] = []
    const writer = {
      append: vi.fn(() => {
        order.push('write')
        return { committedThrough: 7 }
      }),
    }
    const session = {
      runtimeSessionId: 'pi-1',
      prompt: vi.fn(async () => {
        order.push('prompt')
        return { disposition: 'started-turn' as const }
      }),
    }
    const notifyCommitted = vi.fn().mockResolvedValue(undefined)
    const worker = new WorkerSession({
      session: session as never,
      writer: writer as never,
      notifyCommitted,
    })

    await expect(worker.input({ text: 'first prompt' })).resolves.toEqual({
      disposition: 'started-turn',
    })
    expect(order).toEqual(['write', 'prompt'])
    expect(notifyCommitted).toHaveBeenCalledWith(7)
  })

  it('does not call Pi when persisting the user prompt fails', async () => {
    const session = { runtimeSessionId: 'pi-1', prompt: vi.fn() }
    const worker = new WorkerSession({
      session: session as never,
      writer: {
        append: vi.fn(() => {
          throw new Error('disk full')
        }),
      } as never,
      notifyCommitted: vi.fn(),
    })

    await expect(worker.input({ text: 'must remain durable' })).rejects.toThrow('disk full')
    expect(session.prompt).not.toHaveBeenCalled()
  })
})
