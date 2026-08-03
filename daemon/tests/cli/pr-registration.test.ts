import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('pr CLI registration', () => {
  it('exposes the pr command group in top-level help', () => {
    const output = execFileSync(
      process.execPath,
      ['--import', 'tsx', resolve('src/cli/index.ts'), '--help'],
      { encoding: 'utf8' },
    )

    expect(output).toContain('pr                Pull Request 管理')
  })
})
