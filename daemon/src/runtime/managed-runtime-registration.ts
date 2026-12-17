import { getAntigravityVersion } from './antigravity/config'
import { getClaudeVersion } from './claude/version'
import { getCodeBuddyVersion } from './codebuddy/version'
import { getCodexVersion } from './codex/version'
import { getDeepSeekHarnessVersion } from './deepseekharness/version'
import { getGooseVersion } from './goose/config'
import { getKimiVersion } from './kimicode/version'
import {
  MANAGED_RUNTIME_MANIFEST,
  MANAGED_RUNTIME_TYPES,
  type ManagedRuntimeType,
} from './managed-runtime-manifest'
import type { RuntimeManager } from './manager'
import { getMimoVersion } from './mimo/version'
import { getOpenCodeVersion } from './opencode/version'
import { getPiVersion } from './pi/config'
import { getQwenVersion } from './qwencode/version'

type VersionLoader = () => Promise<string | undefined>

const MANAGED_RUNTIME_VERSION_LOADERS = {
  claude: getClaudeVersion,
  codex: getCodexVersion,
  opencode: getOpenCodeVersion,
  codebuddy: getCodeBuddyVersion,
  goose: getGooseVersion,
  mimocode: getMimoVersion,
  qwencode: getQwenVersion,
  kimicode: getKimiVersion,
  deepseekharness: getDeepSeekHarnessVersion,
  pi: getPiVersion,
  antigravity: getAntigravityVersion,
} satisfies Record<ManagedRuntimeType, VersionLoader>

interface RegistrationLogger {
  info(message: string): void
  warn(message: string, error: unknown): void
}

const consoleRegistrationLogger: RegistrationLogger = {
  info: (message) => console.log(message),
  warn: (message, error) => console.warn(message, error),
}

/** Register every managed Runtime independently so one failure does not hide the others. */
export function registerManagedRuntimeMetadata(
  runtimeManager: Pick<RuntimeManager, 'registerManaged'>,
  logger: RegistrationLogger = consoleRegistrationLogger,
): void {
  for (const runtimeType of MANAGED_RUNTIME_TYPES) {
    if (!MANAGED_RUNTIME_MANIFEST[runtimeType].included) continue
    try {
      runtimeManager.registerManaged(runtimeType, MANAGED_RUNTIME_VERSION_LOADERS[runtimeType])
      logger.info(`[server] Registered managed ${runtimeType} runtime metadata`)
    } catch (error) {
      logger.warn(`[server] Failed to register managed runtime metadata for ${runtimeType}:`, error)
    }
  }
}

export async function resolveManagedRuntimeVersion(
  runtimeType: ManagedRuntimeType,
  load: VersionLoader = MANAGED_RUNTIME_VERSION_LOADERS[runtimeType],
): Promise<string | null> {
  try {
    return (await load()) ?? null
  } catch {
    return null
  }
}
