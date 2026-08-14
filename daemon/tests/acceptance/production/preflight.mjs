import {
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
} from '../../../src/runtime/managed-runtime-manifest.ts'

export const ACCEPTANCE_SECRET_NAMES = [
  'ACCEPTANCE_ANTHROPIC_API_KEY',
  'ACCEPTANCE_OPENAI_API_KEY',
  'ACCEPTANCE_OPENAI_RESPONSE_API_KEY',
]

const PROFILE_SECRET = {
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

export function parseAcceptanceEnv(content) {
  const values = Object.create(null)
  for (const line of content.split(/\r?\n/u)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const separator = trimmed.indexOf('=')
    if (separator < 1) throw new Error('Invalid acceptance env line')
    const name = trimmed.slice(0, separator).trim()
    const value = trimmed.slice(separator + 1).trim()
    if (!ACCEPTANCE_SECRET_NAMES.includes(name))
      throw new Error(`Unknown acceptance env key: ${name}`)
    if (Object.hasOwn(values, name)) throw new Error(`Duplicate acceptance env key: ${name}`)
    if (!value) throw new Error(`Acceptance env key is empty: ${name}`)
    values[name] = value
  }
  for (const name of ACCEPTANCE_SECRET_NAMES) {
    if (!Object.hasOwn(values, name)) throw new Error(`Missing acceptance env key: ${name}`)
  }
  return values
}

export function validateEnvFileMode(mode) {
  if ((mode & 0o077) !== 0)
    throw new Error('Acceptance env file permissions must be 0600 or stricter')
}
