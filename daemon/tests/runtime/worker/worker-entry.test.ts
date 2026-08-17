import { describe, expect, it } from 'vitest'
import { resolveWorkerProcessId } from '../../../src/runtime/worker/worker-entry'

describe('worker gate process identity', () => {
  it('reports the gate PID when a supervised Worker child bootstraps', () => {
    expect(resolveWorkerProcessId({ BEECODEAI_WORKER_GATE_PID: '4312' }, 5312)).toBe(4312)
  })

  it('uses the current PID for direct development entry and rejects malformed gate identity', () => {
    expect(resolveWorkerProcessId({}, 5312)).toBe(5312)
    expect(() => resolveWorkerProcessId({ BEECODEAI_WORKER_GATE_PID: 'invalid' }, 5312)).toThrow(
      /positive integer/,
    )
  })
})
