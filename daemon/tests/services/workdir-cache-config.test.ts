import { describe, expect, it } from 'vitest'
import { parseWorkdirCacheConfig } from '../../src/services/workdir-cache-config'

describe('Workdir Cache config', () => {
  it('only permits the exact repository root marker for cwd', () => {
    const entry = {
      id: 'root-cache',
      cwd: '.',
      command: 'mkdir -p output',
      inputs: ['input.txt'],
      outputs: ['output'],
    }

    expect(() =>
      parseWorkdirCacheConfig(JSON.stringify({ version: 1, entries: [entry] })),
    ).not.toThrow()
    expect(() =>
      parseWorkdirCacheConfig(JSON.stringify({ version: 1, entries: [{ ...entry, cwd: './' }] })),
    ).toThrow('entries[0].cwd must not escape cwd')
    expect(() =>
      parseWorkdirCacheConfig(
        JSON.stringify({ version: 1, entries: [{ ...entry, inputs: ['.'] }] }),
      ),
    ).toThrow('entries[0].inputs[0] must not escape cwd')
    expect(() =>
      parseWorkdirCacheConfig(
        JSON.stringify({ version: 1, entries: [{ ...entry, outputs: ['.'] }] }),
      ),
    ).toThrow('entries[0].outputs[0] must not escape cwd')
  })
})
