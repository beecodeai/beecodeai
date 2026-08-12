import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

describe('acceptance Btrfs isolation', () => {
  it('disables real Task subvolumes in the acceptance daemon environment', () => {
    const source = readFileSync(
      new URL('../acceptance/run-acceptance.mjs', import.meta.url),
      'utf8',
    )
    expect(source).toContain('BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED=0')
  })

  it('disables real Task subvolumes before every Vitest test', () => {
    const config = readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8')
    const setupUrl = new URL('../setup.ts', import.meta.url)
    expect(existsSync(fileURLToPath(setupUrl))).toBe(true)
    if (!existsSync(fileURLToPath(setupUrl))) return
    const setup = readFileSync(setupUrl, 'utf8')
    expect(config).toContain("setupFiles: ['tests/setup.ts']")
    expect(setup).toContain("process.env.BEECODEAI_TASK_BTRFS_SUBVOLUMES_ENABLED = 'false'")
  })
})
