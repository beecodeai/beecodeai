import { describe, expect, expectTypeOf, it } from 'vitest'
import {
  assertManagedRuntimeType,
  isManagedRuntimeType,
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../src/runtime/managed-runtime-manifest'

const EXPECTED_RUNTIME_TYPES = [
  'claude',
  'codex',
  'opencode',
  'codebuddy',
  'goose',
  'mimocode',
  'qwencode',
  'kimicode',
  'pi',
] as const

describe('managed runtime manifest', () => {
  it('contains exactly the nine managed runtimes', () => {
    expect(MANAGED_RUNTIME_TYPES).toEqual(EXPECTED_RUNTIME_TYPES)
    expect(Object.keys(MANAGED_RUNTIME_MANIFEST)).toEqual(EXPECTED_RUNTIME_TYPES)
  })

  it('keeps the runtime tuple and ManagedRuntimeType union aligned', () => {
    expectTypeOf<(typeof MANAGED_RUNTIME_TYPES)[number]>().toEqualTypeOf<ManagedRuntimeType>()
  })

  it.each(EXPECTED_RUNTIME_TYPES)('recognizes managed runtime %s', (runtimeType) => {
    expect(isManagedRuntimeType(runtimeType)).toBe(true)
    expect(() => assertManagedRuntimeType(runtimeType)).not.toThrow()
  })

  it('owns the exhaustive acceptance probe and provider mapping, including Pi', () => {
    expect(
      Object.fromEntries(
        MANAGED_RUNTIME_TYPES.map((runtime) => [
          runtime,
          MANAGED_RUNTIME_MANIFEST[runtime].acceptance,
        ]),
      ),
    ).toEqual({
      claude: {
        probe: { kind: 'package', packageName: '@anthropic-ai/claude-agent-sdk' },
        providerProfile: 'anthropic',
      },
      codex: {
        probe: { kind: 'executable', command: 'codex' },
        providerProfile: 'openaiResponses',
      },
      opencode: { probe: { kind: 'executable', command: 'opencode' }, providerProfile: 'openai' },
      codebuddy: {
        probe: { kind: 'package', packageName: '@tencent-ai/agent-sdk' },
        providerProfile: 'openai',
      },
      goose: { probe: { kind: 'executable', command: 'goose' }, providerProfile: 'anthropic' },
      mimocode: { probe: { kind: 'executable', command: 'mimo' }, providerProfile: 'openai' },
      qwencode: {
        probe: { kind: 'package', packageName: '@qwen-code/sdk' },
        providerProfile: 'anthropic',
      },
      kimicode: {
        probe: { kind: 'package', packageName: '@botiverse/kimi-code-sdk' },
        providerProfile: 'anthropic',
      },
      pi: {
        probe: {
          kind: 'packageExecutable',
          packageName: '@earendil-works/pi-coding-agent',
          relativeExecutable: 'dist/cli.js',
        },
        providerProfile: 'openai',
      },
    })
  })

  it('rejects unknown runtimes with the runtime value in the error', () => {
    expect(isManagedRuntimeType('future-runtime')).toBe(false)
    expect(() => assertManagedRuntimeType('future-runtime')).toThrow(/future-runtime/)
  })
})
