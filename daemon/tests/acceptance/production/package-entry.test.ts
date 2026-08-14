import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

describe('production acceptance package entry', () => {
  it('exposes isolated formal and diagnostic commands without the legacy runner modes', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dirname, '../../../package.json'), 'utf8'))
    expect(pkg.scripts['acceptance:production']).toBe(
      'node tests/acceptance/production/run-production.mjs',
    )
    expect(pkg.scripts['acceptance:production:diagnose']).toBe(
      'node tests/acceptance/production/run-production.mjs --diagnostic',
    )
    expect(Object.keys(pkg.scripts)).not.toContain('acceptance:test')
    expect(Object.values(pkg.scripts)).not.toContain(
      expect.stringContaining('tests/acceptance/run-acceptance.mjs'),
    )
  })
})
