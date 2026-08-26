import { existsSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { integrationTestFiles } from '../../vitest.test-files'

describe('test file partitions', () => {
  it('keeps the Bun integration files explicit, unique, and existing', () => {
    expect(new Set(integrationTestFiles).size).toBe(integrationTestFiles.length)
    for (const path of integrationTestFiles) {
      expect(path).toMatch(/^tests\/.+\.test\.ts$/)
      expect(existsSync(path), path).toBe(true)
    }
  })
})
