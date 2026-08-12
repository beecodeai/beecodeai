import { describe, expect, it, vi } from 'vitest'
import { executeCentralMutation } from '@/services/central-mutation.js'

const kinds = [
  'task.update',
  'task.trigger',
  'task.copy',
  'task.close',
  'task.reopen',
  'members',
  'role',
  'pause',
  'resume',
  'comment/workflow',
] as const

describe.each(kinds)('%s OutcomeUnknown contract', () => {
  it('calls mutation once, reconciles once, and rethrows the unknown result', async () => {
    const error = Object.assign(new Error('unknown'), { code: 'OutcomeUnknown' })
    const mutate = vi.fn().mockRejectedValue(error)
    const reconcile = vi.fn().mockResolvedValue(undefined)
    await expect(executeCentralMutation({ mutate, reconcile })).rejects.toBe(error)
    expect(mutate).toHaveBeenCalledTimes(1)
    expect(reconcile).toHaveBeenCalledTimes(1)
  })
})
