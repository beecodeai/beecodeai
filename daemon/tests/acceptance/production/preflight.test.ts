import { describe, expect, it } from 'vitest'
import {
  ACCEPTANCE_SECRET_NAMES,
  parseAcceptanceEnv,
  runtimePreflightPlan,
  validateEnvFileMode,
} from '../../../src/acceptance/production/preflight'
import { MANAGED_RUNTIME_TYPES } from '../../../src/runtime/managed-runtime-manifest'

describe('production acceptance preflight', () => {
  it('derives every runtime probe and credential from the canonical manifest', () => {
    const plan = runtimePreflightPlan()

    expect(plan.map(({ runtimeType }) => runtimeType)).toEqual(MANAGED_RUNTIME_TYPES)
    expect(plan.find(({ runtimeType }) => runtimeType === 'pi')).toMatchObject({
      probe: {
        kind: 'packageExecutable',
        packageName: '@earendil-works/pi-coding-agent',
        relativeExecutable: 'dist/cli.js',
      },
      secretName: 'ACCEPTANCE_OPENAI_API_KEY',
    })
    expect(new Set(plan.map(({ secretName }) => secretName))).toEqual(
      new Set(ACCEPTANCE_SECRET_NAMES),
    )
  })

  it('accepts exactly the three non-empty acceptance secrets without exposing values', () => {
    const secrets = parseAcceptanceEnv(
      [
        'ACCEPTANCE_ANTHROPIC_API_KEY=anthropic-canary',
        'ACCEPTANCE_OPENAI_API_KEY=openai-canary',
        'ACCEPTANCE_OPENAI_RESPONSE_API_KEY=response-canary',
      ].join('\n'),
    )

    expect(Object.keys(secrets)).toEqual(ACCEPTANCE_SECRET_NAMES)
    expect(JSON.stringify({ present: Object.keys(secrets) })).not.toContain('canary')
  })

  it.each([
    'ACCEPTANCE_ANTHROPIC_API_KEY=a\nACCEPTANCE_OPENAI_API_KEY=b',
    'ACCEPTANCE_ANTHROPIC_API_KEY=a\nACCEPTANCE_OPENAI_API_KEY=b\nACCEPTANCE_OPENAI_RESPONSE_API_KEY=',
    'ACCEPTANCE_ANTHROPIC_API_KEY=a\nACCEPTANCE_OPENAI_API_KEY=b\nACCEPTANCE_OPENAI_RESPONSE_API_KEY=c\nEXTRA=x',
    'ACCEPTANCE_ANTHROPIC_API_KEY=a\nACCEPTANCE_ANTHROPIC_API_KEY=b\nACCEPTANCE_OPENAI_API_KEY=c\nACCEPTANCE_OPENAI_RESPONSE_API_KEY=d',
  ])('fails closed for an invalid secret envelope', (content) => {
    expect(() => parseAcceptanceEnv(content)).toThrow()
  })

  it('requires an env file with no group or other permissions', () => {
    expect(() => validateEnvFileMode(0o100600)).not.toThrow()
    expect(() => validateEnvFileMode(0o100400)).not.toThrow()
    expect(() => validateEnvFileMode(0o100640)).toThrow(/0600/)
    expect(() => validateEnvFileMode(0o100604)).toThrow(/0600/)
  })
})

describe('runtime requirement probes', () => {
  it('collects all issues instead of shrinking the runtime set', async () => {
    const { runRuntimeRequirementPreflight } = await import(
      '../../../src/acceptance/production/preflight'
    )
    const result = await runRuntimeRequirementPreflight({
      resolveExecutable: async (command: string) =>
        command === 'goose' ? null : { path: `/bin/${command}`, version: '1.0.0' },
      resolvePackage: async (packageName: string, relativeExecutable?: string) =>
        packageName === '@qwen-code/sdk'
          ? null
          : {
              path: `/node_modules/${packageName}`,
              version: '1.0.0',
              executablePath: relativeExecutable
                ? `/node_modules/${packageName}/${relativeExecutable}`
                : null,
            },
    })

    expect(result.results).toHaveLength(MANAGED_RUNTIME_TYPES.length)
    expect(result.issues.map((issue: { runtimeType: string }) => issue.runtimeType)).toEqual([
      'goose',
      'qwencode',
    ])
    expect(result.ok).toBe(false)
    expect(JSON.stringify(result)).not.toContain('API_KEY')
  })
})

it('validates the credential file and all nine host requirements before side effects', async () => {
  const { runHostPreflight } = await import('../../../bin/acceptance-source-preflight.mjs')
  const result = await runHostPreflight('/secure/acceptance.env', {
    readCredentialFile: async () => ({
      content: [
        'ACCEPTANCE_ANTHROPIC_API_KEY=anthropic-secret',
        'ACCEPTANCE_OPENAI_API_KEY=openai-secret',
        'ACCEPTANCE_OPENAI_RESPONSE_API_KEY=response-secret',
      ].join('\n'),
      mode: 0o100600,
      isFile: true,
    }),
    resolveExecutable: async (command: string) => ({ path: `/bin/${command}`, version: '1.0.0' }),
    resolvePackage: async (packageName: string, relativeExecutable?: string) => ({
      path: `/node_modules/${packageName}`,
      version: '1.0.0',
      executablePath: relativeExecutable
        ? `/node_modules/${packageName}/${relativeExecutable}`
        : null,
    }),
    checkDaemonPort: async () => true,
    checkGit: async () => ({ path: '/usr/bin/git', version: '2.0.0' }),
    checkSource: async () => ({ ok: true, sha: 'a'.repeat(40), node: '24.14.0' }),
  })

  expect(result.ok).toBe(true)
  expect(result.requirements).toHaveLength(MANAGED_RUNTIME_TYPES.length)
  expect(result.credentials).toEqual(
    ACCEPTANCE_SECRET_NAMES.map((name) => ({ name, present: true })),
  )
  expect(JSON.stringify(result)).not.toContain('secret')
})

it('reports every missing host capability without reading or exposing secret values', async () => {
  const { runHostPreflight } = await import('../../../bin/acceptance-source-preflight.mjs')
  const result = await runHostPreflight('/secure/acceptance.env', {
    readCredentialFile: async () => ({ content: '', mode: 0o100644, isFile: false }),
    resolveExecutable: async () => null,
    resolvePackage: async () => null,
    checkDaemonPort: async () => false,
    checkGit: async () => null,
    checkSource: async () => ({ ok: false, issues: ['git tree is not clean'] }),
  })

  expect(result.ok).toBe(false)
  expect(result.issues.map(({ category }: { category: string }) => category)).toEqual(
    expect.arrayContaining(['credentialFile', 'runtime', 'daemonPort', 'git', 'source']),
  )
  expect(
    result.issues.filter(({ category }: { category: string }) => category === 'runtime'),
  ).toHaveLength(MANAGED_RUNTIME_TYPES.length)
  expect(JSON.stringify(result)).not.toMatch(/authorization|token|api[_-]?key.*=/i)
})
