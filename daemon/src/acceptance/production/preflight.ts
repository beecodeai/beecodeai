import {
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from '../../runtime/managed-runtime-manifest'

export const ACCEPTANCE_SECRET_NAMES = [
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_OPENAI_API_KEY',
  'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
] as const

type AcceptanceSecretName = (typeof ACCEPTANCE_SECRET_NAMES)[number]
type ProviderProfile =
  (typeof MANAGED_RUNTIME_MANIFEST)[ManagedRuntimeType]['acceptance']['providerProfile']

const PROFILE_SECRET: Record<ProviderProfile, AcceptanceSecretName> = {
  anthropic: 'ACCEPTANCE_ANTHROPIC_API_KEY',
  openai: 'ACCEPTANCE_OPENAI_API_KEY',
  openaiResponses: 'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
}

export function runtimePreflightPlan() {
  return MANAGED_RUNTIME_TYPES.map((runtimeType) => {
    const acceptance = MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance
    return {
      runtimeType,
      probe: acceptance.probe,
      providerProfile: acceptance.providerProfile,
      secretName: PROFILE_SECRET[acceptance.providerProfile],
    }
  })
}

export function parseAcceptanceEnv(content: string): Record<AcceptanceSecretName, string> {
  const values: Partial<Record<AcceptanceSecretName, string>> = Object.create(null)
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!ACCEPTANCE_SECRET_NAMES.includes(name as AcceptanceSecretName))
      throw new Error(`Unknown acceptance env key: ${name}`)
    const secretName = name as AcceptanceSecretName
    if (Object.hasOwn(values, secretName))
      throw new Error(`Duplicate acceptance env key: ${secretName}`)
    if (!value) throw new Error(`Acceptance env key is empty: ${secretName}`)
    values[secretName] = value
  }
  for (const name of ACCEPTANCE_SECRET_NAMES) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing acceptance env key: ${name}`)
  }
  return values as Record<AcceptanceSecretName, string>
}

export function validateEnvFileMode(mode: number): void {
  if ((mode & 0o077) !== 0)
    throw new Error('Acceptance env file permissions must be 0600 or stricter')
}

type ResolvedRequirement = { path: string; version: string; executablePath?: string | null }
type RequirementIssue = {
  runtimeType: ManagedRuntimeType
  category: 'cli' | 'sdk'
  required: string
}

export async function runRuntimeRequirementPreflight({
  resolveExecutable,
  resolvePackage,
}: {
  resolveExecutable: (command: string) => Promise<ResolvedRequirement | null>
  resolvePackage: (
    packageName: string,
    relativeExecutable?: string,
  ) => Promise<ResolvedRequirement | null>
}) {
  const results: Array<Record<string, unknown>> = []
  const issues: RequirementIssue[] = []
  for (const item of runtimePreflightPlan()) {
    const probe = item.probe
    const resolved =
      probe.kind === 'executable'
        ? await resolveExecutable(probe.command)
        : await resolvePackage(
            probe.packageName,
            probe.kind === 'packageExecutable' ? probe.relativeExecutable : undefined,
          )
    if (!resolved) {
      const issue: RequirementIssue = {
        runtimeType: item.runtimeType,
        category: probe.kind === 'executable' ? 'cli' : 'sdk',
        required: probe.kind === 'executable' ? probe.command : probe.packageName,
      }
      issues.push(issue)
      results.push({ ok: false, ...issue })
      continue
    }
    results.push({
      runtimeType: item.runtimeType,
      ok: true,
      category: probe.kind === 'executable' ? 'cli' : 'sdk',
      path: resolved.executablePath ?? resolved.path,
      version: resolved.version,
    })
  }
  return { ok: issues.length === 0, results, issues }
}
