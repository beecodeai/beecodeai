import { describe, expect, it, vi } from 'vitest'
import { startPromptDriver } from '../../src/services/runtime-session-factory'

describe('startPromptDriver', () => {
  it('does not commit a TaskEvent or mark a turn running when Worker prompt admission fails', async () => {
    const commit = vi.fn()
    const prompt = vi.fn().mockResolvedValue({ disposition: 'failed', reason: '401 unauthorized' })
    const registry = {
      writeUserPrompt: vi.fn(),
      markTurnRunning: vi.fn(),
      markSessionFailed: vi.fn(),
    }
    const stream = (async function* () {
      yield { text: 'retry me', commit }
    })()

    const driver = startPromptDriver(
      stream as never,
      { prompt } as never,
      's1',
      registry as never,
      false,
    )
    await driver.done

    expect(commit).not.toHaveBeenCalled()
    expect(registry.markTurnRunning).not.toHaveBeenCalled()
    expect(registry.markSessionFailed).toHaveBeenCalledWith(
      's1',
      'prompt() failed: 401 unauthorized',
    )
  })
})
