import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  executeDaemonVerifyRuntime,
  type RuntimeVerificationCommandDependencies,
} from '../../src/cli/commands/daemon-verify-runtime'
import { runCli } from '../../src/cli/run-cli'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('daemon verify-runtime CLI', () => {
  it('exposes the product verification command and its file contracts', async () => {
    const result = await runCli({
      argv: ['daemon', 'verify-runtime', '--help'],
      env: {},
      fetch: async () => {
        throw new Error('verify-runtime help must not fetch')
      },
    })

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Usage: beecodeai daemon verify-runtime')
    expect(result.stdout).toContain('--runtime <type>')
    expect(result.stdout).toContain('--provider-config <path>')
    expect(result.stdout).toContain('--json <path>')
    expect(result.requests).toEqual([])
  })

  it('accepts the documented spaced JSON report path', async () => {
    const result = await runCli({
      argv: [
        'daemon',
        'verify-runtime',
        '--runtime',
        'pi',
        '--provider-config',
        'missing-provider.json',
        '--json',
        'runtime-report.json',
      ],
      env: {},
    })

    expect(result.exitCode).toBe(1)
    expect(result.stderr).toContain('missing-provider.json')
    expect(result.stderr).not.toContain('too many arguments')
  })

  it('writes a redacted bound report and fails the command when a scenario fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-cli-'))
    roots.push(root)
    const providerPath = join(root, 'provider.json')
    const reportPath = join(root, 'report.json')
    writeFileSync(
      providerPath,
      JSON.stringify({
        label: 'test-provider',
        model: 'test-model',
        env: { API_TOKEN: 'secret-value', MODEL_ALIAS: 'test-model' },
      }),
    )
    const write = vi.fn()
    const fail = vi.fn()
    const dispose = vi.fn(async () => undefined)
    const dependencies: RuntimeVerificationCommandDependencies = {
      startHost: vi.fn(async () => ({ dispose }) as never),
      runCurriculum: vi.fn(async () => ({
        scenarios: [
          {
            name: 'open-first-turn',
            status: 'failed',
            durationMs: 1,
            num: 1234,
            evidence: { error: 'provider returned secret-value' },
          },
        ],
        invariantViolations: [],
        cleanupEvidence: { kind: 'cgroup', queries: [], verdict: 'clean' },
      })),
      resolveDaemonIdentity: () => ({ kind: 'build', buildId: 'build-1', gitSha: 'git-sha' }),
      resolveRuntimeVersion: async () => 'runtime-1',
      nowIso: (() => {
        const values = ['2026-08-23T00:00:00.000Z', '2026-08-23T00:01:00.000Z']
        return () => values.shift()!
      })(),
    }

    const report = await executeDaemonVerifyRuntime(
      {
        runtime: 'pi',
        providerConfigPath: providerPath,
        jsonPath: reportPath,
        write,
        fail,
      },
      dependencies,
    )

    expect(report.summary).toEqual({ passed: 0, failed: 1, unavailable: 0, total: 1 })
    expect(report.target).toEqual(
      expect.objectContaining({
        daemon: { kind: 'build', buildId: 'build-1', gitSha: 'git-sha' },
        runtimeType: 'pi',
        runtimeVersion: 'runtime-1',
        provider: {
          label: 'test-provider',
          model: '[REDACTED]',
          modelProviderId: null,
          providerKeyEnvNames: ['API_TOKEN', 'MODEL_ALIAS'],
        },
      }),
    )
    expect(readFileSync(reportPath, 'utf8')).not.toContain('secret-value')
    expect(readFileSync(reportPath, 'utf8')).not.toContain('test-model')
    expect(JSON.stringify(report)).not.toContain('secret-value')
    expect(JSON.stringify(report)).not.toContain('test-model')
    expect(fail).toHaveBeenCalledOnce()
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('redacts provider values from startup failures', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-cli-'))
    roots.push(root)
    const providerPath = join(root, 'provider.json')
    writeFileSync(
      providerPath,
      JSON.stringify({
        label: 'test-provider',
        model: 'test-model',
        env: { API_TOKEN: 'startup-secret' },
      }),
    )

    await expect(
      executeDaemonVerifyRuntime(
        {
          runtime: 'pi',
          providerConfigPath: providerPath,
          write: vi.fn(),
          fail: vi.fn(),
        },
        {
          startHost: vi.fn(async () => {
            throw new Error('provider rejected startup-secret')
          }),
          runCurriculum: vi.fn(),
          resolveDaemonIdentity: vi.fn(),
          resolveRuntimeVersion: vi.fn(),
          nowIso: vi.fn(() => '2026-08-23T00:00:00.000Z'),
        } as never,
      ),
    ).rejects.toThrow('provider rejected [REDACTED]')
  })

  it('does not publish a passing report when final host disposal fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'runtime-verification-cli-'))
    roots.push(root)
    const providerPath = join(root, 'provider.json')
    const reportPath = join(root, 'report.json')
    writeFileSync(
      providerPath,
      JSON.stringify({
        label: 'test-provider',
        model: 'test-model',
        env: { API_TOKEN: 'dispose-secret' },
      }),
    )

    await expect(
      executeDaemonVerifyRuntime(
        {
          runtime: 'pi',
          providerConfigPath: providerPath,
          jsonPath: reportPath,
          write: vi.fn(),
          fail: vi.fn(),
        },
        {
          startHost: vi.fn(async () => ({
            dispose: async () => {
              throw new Error('cleanup failed for dispose-secret')
            },
          })),
          runCurriculum: vi.fn(async () => ({
            scenarios: [],
            invariantViolations: [],
            cleanupEvidence: { kind: 'cgroup', queries: [], verdict: 'clean' },
          })),
          resolveDaemonIdentity: () => ({ kind: 'build', buildId: 'build-1', gitSha: 'git-sha' }),
          resolveRuntimeVersion: async () => 'runtime-1',
          nowIso: vi.fn(() => '2026-08-23T00:00:00.000Z'),
        } as never,
      ),
    ).rejects.toThrow('cleanup failed for [REDACTED]')
    expect(existsSync(reportPath)).toBe(false)
  })
})
