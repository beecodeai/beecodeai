import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { createSuiteCommands } from '../../scripts/run-test-suite.mjs'

describe('clean-checkout test build gate', () => {
  it('keeps builds in the suite runner instead of Vitest project setup', () => {
    const configs = [
      '../../vitest.config.ts',
      '../../vitest.integration.config.ts',
      '../../vitest.node.config.ts',
    ].map((path) => readFileSync(new URL(path, import.meta.url), 'utf8'))

    for (const config of configs) expect(config).not.toContain('globalSetup')
  })

  it('builds full and integration once while unit remains build-free', () => {
    expect(createSuiteCommands('unit').map(({ name }) => name)).toEqual([
      'runner contracts',
      'unit',
    ])
    expect(createSuiteCommands('integration').map(({ name }) => name)).toEqual([
      'build',
      'bun integration',
      'node integration',
    ])
    expect(createSuiteCommands('full').map(({ name }) => name)).toEqual([
      'build',
      'runner contracts',
      'unit',
      'bun integration',
      'node integration',
    ])
  })

  it('keeps public package commands on the bounded suite runner', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
    expect(pkg.scripts.test).toBe('npm run test:full')
    expect(pkg.scripts['test:unit']).toBe('node scripts/run-test-suite.mjs unit')
    expect(pkg.scripts['test:integration']).toBe('node scripts/run-test-suite.mjs integration')
    expect(pkg.scripts['test:full']).toBe('node scripts/run-test-suite.mjs full')
  })
})
