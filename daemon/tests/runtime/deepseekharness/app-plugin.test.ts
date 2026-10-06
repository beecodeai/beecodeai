import { describe, expect, it } from 'vitest'
import { DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE } from '../../../src/runtime/deepseekharness/app-plugin'
import { DEEPSEEK_HARNESS_RPC_ERROR } from '../../../src/runtime/deepseekharness/rpc'

/**
 * The app plugin runs inside the DSH process and cannot import daemon modules, so
 * its JSON-RPC error codes are embedded as literals. This guard keeps the two
 * definitions in sync; a mismatch would silently break resume classification.
 */
describe('DSH app plugin source', () => {
  it('keeps the stable RPC codes in sync with the daemon', () => {
    for (const code of Object.values(DEEPSEEK_HARNESS_RPC_ERROR)) {
      expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain(String(code))
    }
  })

  it('owns the single stdio surface and the expected methods', () => {
    for (const method of [
      'initialize',
      'session/create',
      'session/resume',
      'session/prompt',
      'session/cancel',
      'shutdown',
    ]) {
      expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain(method)
    }
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('input.consumed')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('capability self-check failed')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).not.toContain('require(')
  })

  it('bridges the DSH default model for agents created without an explicit route', () => {
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('agentDefaultModel')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('installDefaultModelRoute')
    expect(DEEPSEEK_HARNESS_APP_PLUGIN_SOURCE).toContain('system-prompt/assemble')
  })
})
