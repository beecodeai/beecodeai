import { describe, expect, it } from 'vitest'
import {
  hasFailedRuntime,
  parseAcceptanceArgs,
  shouldCleanWebappE2eArtifacts,
} from './runner-options.mjs'

describe('acceptance runner options', () => {
  it('parses the webapp E2E mode and forwards Playwright arguments', () => {
    const options = parseAcceptanceArgs(['--mode=webapp-e2e', '--grep=Models', '--headed'])

    expect(options).toMatchObject({ mode: 'webapp-e2e', keepArtifacts: false })
    expect(options.playwrightArgs).toEqual(['--grep=Models', '--headed'])
  })

  it('only preserves E2E artifacts when explicitly requested', () => {
    expect(shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=webapp-e2e']))).toBe(true)
    expect(
      shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=webapp-e2e', '--keep-artifacts'])),
    ).toBe(false)
    expect(shouldCleanWebappE2eArtifacts(parseAcceptanceArgs(['--mode=test']))).toBe(false)
  })

  it('marks a runtime acceptance run failed when any runtime fails', () => {
    expect(hasFailedRuntime([{ ok: true }, { ok: false }])).toBe(true)
    expect(hasFailedRuntime([{ ok: true }])).toBe(false)
  })
})
