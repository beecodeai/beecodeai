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
        probe: {
          kind: 'package',
          packageName: '@anthropic-ai/claude-agent-sdk',
          remediation: 'npm ci',
        },
        compiledAdapter: 'runtime/claude/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      codex: {
        probe: {
          kind: 'executable',
          command: 'codex',
          remediation: 'npm install --global @openai/codex',
        },
        compiledAdapter: 'runtime/codex/worker-adapter.js',
        providerProfile: 'openaiResponses',
      },
      opencode: {
        probe: {
          kind: 'executable',
          command: 'opencode',
          remediation: 'curl -fsSL https://opencode.ai/install | bash',
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/opencode/worker-adapter.js',
      },
      codebuddy: {
        probe: {
          kind: 'package',
          packageName: '@tencent-ai/agent-sdk',
          remediation: 'npm ci',
        },
        compiledAdapter: 'runtime/codebuddy/worker-adapter.js',
        providerProfile: 'openai',
      },
      goose: {
        probe: {
          kind: 'executable',
          command: 'goose',
          remediation:
            'curl -fsSL https://github.com/block/goose/releases/download/stable/download_cli.sh | bash',
        },
        providerProfile: 'anthropic',
        compiledAdapter: 'runtime/goose/worker-adapter.js',
      },
      mimocode: {
        probe: {
          kind: 'executable',
          command: 'mimo',
          remediation: 'npm install --global @mimo-ai/cli',
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/mimo/worker-adapter.js',
      },
      qwencode: {
        probe: { kind: 'package', packageName: '@qwen-code/sdk', remediation: 'npm ci' },
        compiledAdapter: 'runtime/qwencode/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      kimicode: {
        probe: {
          kind: 'package',
          packageName: '@botiverse/kimi-code-sdk',
          remediation: 'npm ci',
        },
        compiledAdapter: 'runtime/kimicode/worker-adapter.js',
        providerProfile: 'anthropic',
      },
      pi: {
        probe: {
          kind: 'packageExecutable',
          packageName: '@earendil-works/pi-coding-agent',
          relativeExecutable: 'dist/cli.js',
          remediation: 'npm ci',
        },
        providerProfile: 'openai',
        compiledAdapter: 'runtime/pi/worker-adapter.js',
      },
    })
  })

  it('rejects unknown runtimes with the runtime value in the error', () => {
    expect(isManagedRuntimeType('future-runtime')).toBe(false)
    expect(() => assertManagedRuntimeType('future-runtime')).toThrow(/future-runtime/)
  })
})
