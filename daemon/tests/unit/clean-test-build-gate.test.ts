import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { buildDist } from '../global-setup'

describe('clean-checkout test build gate', () => {
  it('registers one root global setup instead of a per-worker build', () => {
    const config = readFileSync(new URL('../../vitest.config.ts', import.meta.url), 'utf8')
    const workerSetup = readFileSync(new URL('../setup.ts', import.meta.url), 'utf8')

    expect(config).toContain("globalSetup: ['tests/global-setup.ts']")
    expect(workerSetup).not.toMatch(/npm run build|tsc-alias|\btsc\b/)
  })

  it('runs the existing build command exactly once', () => {
    const run = vi.fn(() => ({ status: 0, signal: null, error: undefined }))

    buildDist(run)

    expect(run).toHaveBeenCalledTimes(1)
    expect(run).toHaveBeenCalledWith('npm', ['run', 'build'], {
      cwd: expect.any(String),
      encoding: 'utf8',
      stdio: 'inherit',
    })
  })

  it('fails closed when the build does not exit successfully', () => {
    const failure = new Error('cannot start npm')
    expect(() => buildDist(() => ({ status: null, signal: null, error: failure }))).toThrow(failure)
    expect(() => buildDist(() => ({ status: 2, signal: null, error: undefined }))).toThrow(
      'Daemon test prebuild failed with exit status 2',
    )
    expect(() => buildDist(() => ({ status: null, signal: 'SIGTERM', error: undefined }))).toThrow(
      'Daemon test prebuild terminated by SIGTERM',
    )
  })
})
