import { describe, expect, it } from 'vitest'
import { describeWorkerError } from '../../../src/runtime/worker/worker-server'

describe('describeWorkerError', () => {
  it('uses the Error message', () => {
    expect(describeWorkerError(new Error('mimo close exploded'))).toBe('mimo close exploded')
  })

  it('flattens AggregateError into the joined inner reasons', () => {
    const error = new AggregateError(
      [
        new Error('runtime close failed: CLI process terminated by signal SIGTERM'),
        new Error('writer lease cleanup failed'),
      ],
      'worker session close failed',
    )
    expect(describeWorkerError(error)).toBe(
      'runtime close failed: CLI process terminated by signal SIGTERM; writer lease cleanup failed',
    )
  })

  it('stringifies non-Error values', () => {
    expect(describeWorkerError('boom')).toBe('boom')
  })
})
