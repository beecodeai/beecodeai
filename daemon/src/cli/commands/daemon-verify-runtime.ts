import { writeFile } from 'node:fs/promises'
import { arch, platform } from 'node:process'
import type { Command } from 'commander'
import { buildGitSha, buildId } from '../../build-metadata'
import {
  assertManagedRuntimeType,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest.js'
import type { RuntimeVerificationHost } from '../../runtime/verification/host'
import {
  providerIdentity,
  type RuntimeVerificationProviderConfig,
  readRuntimeVerificationProviderConfig,
} from '../../runtime/verification/provider-config'
import {
  RUNTIME_VERIFICATION_CURRICULUM_VERSION,
  type RuntimeVerificationDaemonIdentity,
  type RuntimeVerificationReport,
  redactProviderEnvValues,
} from '../../runtime/verification/report'
import {
  resolveRuntimeVerificationDaemonIdentity,
  resolveSourceRuntimeVerificationIdentity,
} from '../../runtime/verification/target'
import type { CliCommandServices } from '../runtime-services'

interface RuntimeVerificationCurriculumResult {
  readonly scenarios: RuntimeVerificationReport['scenarios']
  readonly invariantViolations: RuntimeVerificationReport['invariantViolations']
  readonly cleanupEvidence: RuntimeVerificationReport['cleanupEvidence']
}

export interface RuntimeVerificationCommandDependencies {
  readonly startHost: (options: {
    readonly runtimeType: ManagedRuntimeType
    readonly providerConfig: RuntimeVerificationProviderConfig
  }) => Promise<RuntimeVerificationHost>
  readonly runCurriculum: (options: {
    readonly host: RuntimeVerificationHost
  }) => Promise<RuntimeVerificationCurriculumResult>
  readonly resolveDaemonIdentity: () => RuntimeVerificationDaemonIdentity
  readonly resolveRuntimeVersion: (runtimeType: ManagedRuntimeType) => Promise<string | null>
  readonly nowIso: () => string
}

const commandDependencies: RuntimeVerificationCommandDependencies = {
  startHost: async (options) => {
    const { startRuntimeVerificationHost } = await import('../../runtime/verification/host')
    return startRuntimeVerificationHost(options)
  },
  runCurriculum: async (options) => {
    const { runRuntimeVerificationCurriculum } = await import(
      '../../runtime/verification/curriculum'
    )
    return runRuntimeVerificationCurriculum(options)
  },
  resolveDaemonIdentity: () =>
    resolveRuntimeVerificationDaemonIdentity({
      buildId,
      buildGitSha,
      resolveSource: () => resolveSourceRuntimeVerificationIdentity(),
    }),
  resolveRuntimeVersion: async (runtimeType) => {
    const { resolveManagedRuntimeVersion } = await import(
      '../../runtime/managed-runtime-registration'
    )
    return resolveManagedRuntimeVersion(runtimeType)
  },
  nowIso: () => new Date().toISOString(),
}

export async function executeDaemonVerifyRuntime(
  options: {
    readonly runtime: string
    readonly providerConfigPath: string
    readonly jsonPath?: string
    readonly write: (value: string) => void
    readonly fail: () => void
  },
  dependencies: RuntimeVerificationCommandDependencies = commandDependencies,
): Promise<RuntimeVerificationReport> {
  assertManagedRuntimeType(options.runtime)
  const runtimeType = options.runtime
  const providerConfig = await readRuntimeVerificationProviderConfig(options.providerConfigPath)
  try {
    const startedAt = dependencies.nowIso()
    const host = await dependencies.startHost({ runtimeType, providerConfig })
    let report: RuntimeVerificationReport
    try {
      const curriculum = await dependencies.runCurriculum({ host })
      const summary = {
        passed: curriculum.scenarios.filter((scenario) => scenario.status === 'passed').length,
        failed: curriculum.scenarios.filter((scenario) => scenario.status === 'failed').length,
        total: curriculum.scenarios.length,
      }
      const unredacted: RuntimeVerificationReport = {
        target: {
          daemon: dependencies.resolveDaemonIdentity(),
          platform,
          arch,
          runtimeType,
          runtimeVersion: await dependencies.resolveRuntimeVersion(runtimeType),
          provider: providerIdentity(providerConfig),
        },
        curriculum: { version: RUNTIME_VERIFICATION_CURRICULUM_VERSION },
        startedAt,
        finishedAt: dependencies.nowIso(),
        ...curriculum,
        summary,
      }
      const redacted = redactProviderEnvValues(
        unredacted,
        providerConfig.env,
      ) as RuntimeVerificationReport
      report = {
        ...redacted,
        target: { ...redacted.target, provider: providerIdentity(providerConfig) },
      }
    } finally {
      await host.dispose()
    }
    if (options.jsonPath) {
      await writeFile(options.jsonPath, `${JSON.stringify(report, null, 2)}\n`)
    }
    options.write(
      `Runtime ${runtimeType}: ${report.summary.passed}/${report.summary.total} scenarios passed; cleanup=${report.cleanupEvidence.verdict}`,
    )
    if (
      report.summary.failed > 0 ||
      report.invariantViolations.length > 0 ||
      report.cleanupEvidence.verdict !== 'clean'
    ) {
      options.fail()
    }
    return report
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(String(redactProviderEnvValues(message, providerConfig.env)))
  }
}

export function registerDaemonVerifyRuntimeCommand(
  daemon: Command,
  services: CliCommandServices,
): void {
  daemon
    .command('verify-runtime')
    .description('验证 Runtime Adapter 合同')
    .requiredOption('--runtime <type>', 'Runtime 类型')
    .requiredOption('--provider-config <path>', 'provider 配置 JSON 文件')
    .option('--json <path>', '写入 JSON 报告文件')
    .action(
      services.withErrorHandling(
        async (options: { runtime: string; providerConfig: string; json?: string }) => {
          await executeDaemonVerifyRuntime({
            runtime: options.runtime,
            providerConfigPath: options.providerConfig,
            jsonPath: options.json,
            write: services.write,
            fail: () => services.runtime.fail(),
          })
        },
      ),
    )
}
