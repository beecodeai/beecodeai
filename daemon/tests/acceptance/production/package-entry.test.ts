import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { describe, expect, it } from 'vitest'

const daemonRoot = join(import.meta.dirname, '../../..')

function trackedSourceFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    if (name === 'node_modules' || name === 'dist' || name === '.git') return []
    const path = join(root, name)
    return statSync(path).isDirectory() ? trackedSourceFiles(path) : [path]
  })
}

describe('production acceptance package entry', () => {
  it('runs only the compiled formal and diagnostic entries', () => {
    const pkg = JSON.parse(readFileSync(join(daemonRoot, 'package.json'), 'utf8'))
    expect(pkg.scripts['acceptance:production']).toBe(
      'npm run build && node dist/acceptance/production/run-production.js',
    )
    expect(pkg.scripts['acceptance:production:diagnose']).toBe(
      'npm run build && node dist/acceptance/production/run-production.js --diagnostic',
    )
    expect(Object.keys(pkg.scripts)).not.toContain('acceptance:test')
    expect(Object.keys(pkg.scripts)).not.toContain('acceptance:server')
    expect(
      [pkg.scripts['acceptance:production'], pkg.scripts['acceptance:production:diagnose']].join(
        '\n',
      ),
    ).not.toMatch(/tests\/acceptance|tsx/)
  })

  it('physically removes the legacy runner contract and all source references', () => {
    expect(existsSync(join(daemonRoot, 'tests/acceptance/run-acceptance.mjs'))).toBe(false)
    expect(existsSync(join(daemonRoot, 'tests/acceptance/seed.ts'))).toBe(false)
    const forbidden =
      /acceptance:test|acceptance:server|run-acceptance\.mjs|--env-file=\/secure\/acceptance\.env/
    const references = trackedSourceFiles(daemonRoot)
      .filter((path) => path !== import.meta.filename)
      .filter((path) => /\.(?:[cm]?[jt]s|md|json)$/.test(path))
      .filter((path) => forbidden.test(readFileSync(path, 'utf8')))
      .map((path) => relative(daemonRoot, path))
    expect(references).toEqual([])
  })
})
