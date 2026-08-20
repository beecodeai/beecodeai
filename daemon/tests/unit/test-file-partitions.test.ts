import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { bunIntegrationTestFiles, nodeCompatTestFiles } from '../../vitest.test-files'

describe('test file partitions', () => {
  it('keeps integration files explicit, existing, and disjoint', () => {
    const all = [...bunIntegrationTestFiles, ...nodeCompatTestFiles]

    expect(new Set(all).size).toBe(all.length)
    for (const path of all) {
      expect(path).toMatch(/^tests\/.+\.test\.ts$/)
      expect(existsSync(path), path).toBe(true)
    }
  })
})
