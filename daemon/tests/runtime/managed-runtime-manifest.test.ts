import { describe, expect, expectTypeOf, it } from 'vitest'
import { remediationFor } from '../../src/runtime/engine-install-catalog'
import {
  assertManagedRuntimeType,
  isManagedRuntimeType,
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
  REQUIRED_MANAGED_RUNTIME_TYPES,
} from '../../src/runtime/managed-runtime-manifest'

const EXPECTED_RUNTIME_TYPES = [
  'deepseekharness',
  'pi',
  'claude',
  'codex',
  'codebuddy',
  'opencode',
  'goose',
  'kimicode',
  'mimocode',
  'qwencode',
  'antigravity',
] as const

describe('managed runtime manifest', () => {
  it('contains exactly the eleven managed runtimes', () => {
    expect(MANAGED_RUNTIME_TYPES).toEqual(EXPECTED_RUNTIME_TYPES)
    expect(Object.keys(MANAGED_RUNTIME_MANIFEST)).toEqual(EXPECTED_RUNTIME_TYPES)
  })

  it('keeps the runtime tuple and ManagedRuntimeType union aligned', () => {
    expectTypeOf<(typeof MANAGED_RUNTIME_TYPES)[number]>().toEqualTypeOf<ManagedRuntimeType>()
  })

  it('derives all eleven required runtimes from the manifest delivery level', () => {
    expect(REQUIRED_MANAGED_RUNTIME_TYPES).toEqual(EXPECTED_RUNTIME_TYPES)
    expect(
      MANAGED_RUNTIME_TYPES.filter(
        (runtimeType) => MANAGED_RUNTIME_MANIFEST[runtimeType].deliveryLevel === 'required',
      ),
    ).toEqual(REQUIRED_MANAGED_RUNTIME_TYPES)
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
        probe: {
          kind: 'executable',
          command: 'claude',
          remediation: remediationFor('claude'),
        },
        compiledAdapter: 'runtime/claude/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      codex: {
        probe: {
          kind: 'executable',
          command: 'codex',
          remediation: remediationFor('codex'),
        },
        compiledAdapter: 'runtime/codex/worker-adapter.js',
        providerProfile: 'openaiResponses',
      },
      opencode: {
        probe: {
          kind: 'executable',
          command: 'opencode',
          remediation: remediationFor('opencode'),
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/opencode/worker-adapter.js',
      },
      codebuddy: {
        probe: {
          kind: 'executable',
          command: 'codebuddy',
          remediation: remediationFor('codebuddy'),
        },
        compiledAdapter: 'runtime/codebuddy/worker-adapter.js',
        providerProfile: 'openai',
      },
      goose: {
        probe: {
          kind: 'executable',
          command: 'goose',
          remediation: remediationFor('goose'),
        },
        providerProfile: 'anthropic',
        compiledAdapter: 'runtime/goose/worker-adapter.js',
      },
      mimocode: {
        probe: {
          kind: 'executable',
          command: 'mimo',
          remediation: remediationFor('mimocode'),
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/mimo/worker-adapter.js',
      },
      qwencode: {
        probe: {
          kind: 'executable',
          command: 'qwen',
          remediation: remediationFor('qwencode'),
        },
        compiledAdapter: 'runtime/qwencode/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      kimicode: {
        probe: {
          kind: 'executable',
          command: 'kimi',
          remediation: remediationFor('kimicode'),
        },
        compiledAdapter: 'runtime/kimicode/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      deepseekharness: {
        probe: {
          kind: 'executable',
          command: 'dsh',
          remediation: remediationFor('deepseekharness'),
        },
        compiledAdapter: 'runtime/deepseekharness/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      pi: {
        probe: {
          kind: 'executable',
          command: 'pi',
          remediation: remediationFor('pi'),
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/pi/worker-adapter.js',
      },
      antigravity: {
        probe: {
          kind: 'executable',
          command: 'agy',
          remediation: remediationFor('antigravity'),
        },
        providerProfile: 'gemini',
        compiledAdapter: 'runtime/antigravity/worker-adapter.js',
      },
    })
  })

  it('declares the compiled execution boundary for every runtime', () => {
    expect(
      Object.fromEntries(
        MANAGED_RUNTIME_TYPES.map((runtimeType) => {
          const runtime = MANAGED_RUNTIME_MANIFEST[runtimeType]
          return [
            runtimeType,
            {
              included: runtime.included,
              deliveryLevel: runtime.deliveryLevel,
              execution: runtime.execution,
              command: 'command' in runtime ? runtime.command : undefined,
            },
          ]
        }),
      ),
    ).toEqual({
      claude: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'claude',
      },
      codex: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'codex',
      },
      opencode: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'opencode',
      },
      codebuddy: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'codebuddy',
      },
      goose: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'goose',
      },
      mimocode: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'mimo',
      },
      qwencode: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'qwen',
      },
      kimicode: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'kimi',
      },
      deepseekharness: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'dsh',
      },
      pi: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'pi',
      },
      antigravity: {
        included: true,
        deliveryLevel: 'required',
        execution: 'externalProduct',
        command: 'agy',
      },
    })
  })

  it('classifies mid-turn input capability per runtime', () => {
    expect(
      Object.fromEntries(
        MANAGED_RUNTIME_TYPES.map((runtimeType) => [
          runtimeType,
          MANAGED_RUNTIME_MANIFEST[runtimeType].midTurnInput,
        ]),
      ),
    ).toEqual({
      claude: 'steer',
      codex: 'steer',
      codebuddy: 'steer',
      opencode: 'steer',
      pi: 'steer',
      deepseekharness: 'steer',
      goose: 'queue',
      kimicode: 'queue',
      mimocode: 'steer',
      qwencode: 'queue',
      antigravity: 'steer',
    })
  })

  it('rejects unknown runtimes with the runtime value in the error', () => {
    expect(isManagedRuntimeType('future-runtime')).toBe(false)
    expect(() => assertManagedRuntimeType('future-runtime')).toThrow(/future-runtime/)
  })
})
