import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { createSuiteCommands } from '../../scripts/run-test-suite.mjs'

// 版本唯一来源是 .mise.toml，读取器在 deploy；跨模块只走 CLI（不 import）。
const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url))
function readBunVersion(): string {
  return execFileSync(
    process.execPath,
    [join(repositoryRoot, 'deploy/tool-versions.mjs'), '--print', 'bun'],
    { encoding: 'utf8' },
  ).trim()
}

describe('clean-checkout test build gate', () => {
  it('keeps builds in the suite runner instead of Vitest project setup', () => {
    const configs = ['../../vitest.config.ts', '../../vitest.integration.config.ts'].map((path) =>
      readFileSync(new URL(path, import.meta.url), 'utf8'),
    )

    for (const config of configs) expect(config).not.toContain('globalSetup')
  })

  it('runs build contracts after one build while unit remains build-free', () => {
    expect(createSuiteCommands('unit').map(({ name }) => name)).toEqual(['unit'])
    expect(createSuiteCommands('integration').map(({ name }) => name)).toEqual([
      'build',
      'runner contracts',
      'integration',
    ])
    expect(createSuiteCommands('full').map(({ name }) => name)).toEqual([
      'build',
      'runner contracts',
      'unit',
      'integration',
    ])
  })

  it('keeps public package commands on the bounded suite runner', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(pkg.packageManager).toBe(`bun@${readBunVersion()}`)
    expect(pkg.scripts.test).toBe('bun run test:full')
    expect(pkg.scripts['test:unit']).toBe('bun scripts/run-test-suite.mjs unit')
    expect(pkg.scripts['test:integration']).toBe('bun scripts/run-test-suite.mjs integration')
    expect(pkg.scripts['test:full']).toBe('bun scripts/run-test-suite.mjs full')
    expect(pkg.scripts['test:node-compat']).toBeUndefined()
    expect(pkg.scripts['test:bun']).toBeUndefined()
    expect(Object.values(pkg.scripts).join('\n')).not.toMatch(
      /(?:^|\s)(?:node|npm|npx|tsx)(?:\s|$)/,
    )
    expect(pkg.dependencies.undici).toBeUndefined()
    expect(pkg.devDependencies.tsx).toBeUndefined()
    expect(existsSync('bun.lock')).toBe(true)
    expect(existsSync('package-lock.json')).toBe(false)
    expect(existsSync('vitest.node.config.ts')).toBe(false)
  })
})
