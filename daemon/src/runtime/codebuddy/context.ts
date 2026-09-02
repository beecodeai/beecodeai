import { getLoginEnvironment } from '../../services/login-shell'
import { resolveExternalProduct } from '../external-product'
import { resolveCodeBuddyLaunch } from './launch'
import { stripCodeBuddyProviderEnv } from './shared'

const CODEBUDDY_IDENTITY_KEYS = [
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'CODEBUDDY_CONFIG_DIR',
  'CODEBUDDY_AUTH_TOKEN',
  'ACC_PRODUCT_CONFIG_PATH',
  'CODEBUDDY_INTERNET_ENVIRONMENT',
  'CODEBUDDY_INTERNET_ENVIROMENT',
  'CODEBUDDY_COPILOT_INTERNET_ENVIRONMENT',
  'ENV_PRODUCT_CLI_ACCOUNT_TYPE',
] as const

export interface CodeBuddyIdentity {
  executable: string
  environment: Record<string, string>
  identityEnvironment: Record<string, string>
}

interface ResolveCodeBuddyIdentityOptions {
  cwd?: string
  getEnvironment?: (cwd: string) => Promise<Readonly<Record<string, string>>>
}

/** Resolves the computer-level CodeBuddy identity used by models, OAuth and Sessions. */
export async function resolveCodeBuddyIdentity(
  options: ResolveCodeBuddyIdentityOptions = {},
): Promise<CodeBuddyIdentity | undefined> {
  const cwd = options.cwd ?? process.cwd()
  const environment = stripCodeBuddyProviderEnv({
    ...(await (options.getEnvironment ?? getLoginEnvironment)(cwd)),
  })
  const product = await resolveExternalProduct('codebuddy', {
    cwd,
    resolvedEnv: environment,
  })
  if (!product) return undefined
  return {
    executable: product.executable,
    environment,
    identityEnvironment: pickCodeBuddyIdentityEnvironment(environment),
  }
}

export function createCodeBuddySdkLaunch(identity: CodeBuddyIdentity, sessionDir: string) {
  return resolveCodeBuddyLaunch(identity.executable, sessionDir)
}

/** Keeps only values that select CodeBuddy credentials/product state. */
export function pickCodeBuddyIdentityEnvironment(
  environment: Readonly<Record<string, string>>,
): Record<string, string> {
  return Object.fromEntries(
    CODEBUDDY_IDENTITY_KEYS.flatMap((key) => {
      const value = environment[key]
      return value === undefined ? [] : [[key, value]]
    }),
  )
}

/** Applies computer identity over a workdir environment, including explicit unsets. */
export function applyCodeBuddyIdentityEnvironment(
  environment: Readonly<Record<string, string>>,
  identityEnvironment: Readonly<Record<string, string>>,
): Record<string, string> {
  const result = { ...environment }
  for (const key of CODEBUDDY_IDENTITY_KEYS) delete result[key]
  return { ...result, ...identityEnvironment }
}
