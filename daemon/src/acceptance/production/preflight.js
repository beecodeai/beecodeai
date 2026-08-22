// @ts-check
import {
  MANAGED_RUNTIME_MANIFEST,
  REQUIRED_MANAGED_RUNTIME_TYPES,
} from '../../runtime/managed-runtime-manifest.js'

export const ACCEPTANCE_SECRET_NAMES = /** @type {const} */ ([
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_OPENAI_API_KEY',
  'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
])

export const ACCEPTANCE_CONFIG_NAMES = /** @type {const} */ ([
  'ACCEPTANCE_ANTHROPIC_BASE_URL',
  'ACCEPTANCE_ANTHROPIC_MODEL',
  'ACCEPTANCE_OPENAI_BASE_URL',
  'ACCEPTANCE_OPENAI_MODEL',
  'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL',
  'ACCEPTANCE_OPENAI_RESPONSE_MODEL',
])

/** @typedef {(typeof ACCEPTANCE_SECRET_NAMES)[number]} AcceptanceSecretName */
/** @typedef {(typeof ACCEPTANCE_CONFIG_NAMES)[number]} AcceptanceConfigName */
/** @typedef {(typeof MANAGED_RUNTIME_MANIFEST)[import('../../runtime/managed-runtime-manifest.js').ManagedRuntimeType]['acceptance']['providerProfile']} ProviderProfile */

/** @type {Record<ProviderProfile, AcceptanceSecretName>} */
const PROFILE_SECRET = {
  anthropic: 'ACCEPTANCE_ANTHROPIC_API_KEY',
  openai: 'ACCEPTANCE_OPENAI_API_KEY',
  openaiResponses: 'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
}

export function runtimePreflightPlan() {
  return REQUIRED_MANAGED_RUNTIME_TYPES.map((runtimeType) => {
    const acceptance = MANAGED_RUNTIME_MANIFEST[runtimeType].acceptance
    return {
      runtimeType,
      probe: acceptance.probe,
      providerProfile: acceptance.providerProfile,
      secretName: PROFILE_SECRET[acceptance.providerProfile],
    }
  })
}

/** @param {string} content @returns {Record<AcceptanceSecretName | AcceptanceConfigName, string>} */
export function parseAcceptanceEnv(content) {
  /** @type {Partial<Record<AcceptanceSecretName | AcceptanceConfigName, string>>} */
  const values = Object.create(null)
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (
      !ACCEPTANCE_SECRET_NAMES.includes(/** @type {AcceptanceSecretName} */ (name)) &&
      !ACCEPTANCE_CONFIG_NAMES.includes(/** @type {AcceptanceConfigName} */ (name))
    )
      throw new Error(`Unknown acceptance env key: ${name}`)
    const configName = /** @type {AcceptanceSecretName | AcceptanceConfigName} */ (name)
    if (Object.hasOwn(values, configName))
      throw new Error(`Duplicate acceptance env key: ${configName}`)
    if (!value) throw new Error(`Acceptance env key is empty: ${configName}`)
    values[configName] = value
  }
  for (const name of [...ACCEPTANCE_SECRET_NAMES, ...ACCEPTANCE_CONFIG_NAMES]) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing acceptance env key: ${name}`)
  }
  return /** @type {Record<AcceptanceSecretName | AcceptanceConfigName, string>} */ (values)
}

/** @param {number} mode */
export function validateEnvFileMode(mode) {
  if ((mode & 0o077) !== 0)
    throw new Error('Acceptance env file permissions must be 0600 or stricter')
}

/** @typedef {{path: string, version: string, executablePath?: string | null}} ResolvedRequirement */
/** @typedef {{runtimeType: import('../../runtime/managed-runtime-manifest.js').ManagedRuntimeType, category: 'cli'|'sdk', required: string}} RequirementIssue */

/** @param {{resolveExecutable: (command: string) => Promise<ResolvedRequirement|null>, resolvePackage: (packageName: string, relativeExecutable?: string) => Promise<ResolvedRequirement|null>}} resolvers */
export async function runRuntimeRequirementPreflight({ resolveExecutable, resolvePackage }) {
  /** @type {Array<Record<string, unknown>>} */
  const results = []
  /** @type {RequirementIssue[]} */
  const issues = []
  for (const item of runtimePreflightPlan()) {
    const probe = item.probe
    const resolved =
      probe.kind === 'executable'
        ? await resolveExecutable(probe.command)
        : await resolvePackage(probe.packageName)
    if (!resolved) {
      /** @type {RequirementIssue} */
      const issue = {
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
