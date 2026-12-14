import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
  MIMO_OFFICIAL_PROVIDER_KEY,
  type ServerInstance,
} from '../../services/opencode-server'
import { resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { MimoRuntimeSession } from './MimoRuntimeSession'
import { isOfficialMimoBaseURL } from './official'

/** Loaded only after the managed Worker is attached and has received its bootstrap config. */
export async function createMimoWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<MimoRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('MiMo Worker start config is missing providerEnv')
  // Builtin mode: no product provider attached; MiMo uses its own auth and
  // configured default model.
  const providerID = config.modelProviderId
  const providerConfig = providerID
    ? buildOpencodeProviderFromEnv(providerID, providerEnv, {
        // 官方 MiMo 端点（原始 Base URL 命中 xiaomimimo.com）走官方 provider id，
        // 让 MiMo Code 内置目录声明能力；其它 provider 保持自配默认声明。
        officialProviderKey: isOfficialMimoBaseURL(config.originalBaseUrl)
          ? MIMO_OFFICIAL_PROVIDER_KEY
          : undefined,
        // 只有 OpenAI Chat 协议透传推理强度；其余协议由引擎按模型能力决定。
        ...(config.modelApi === 'openai.chat' && config.reasoningEffort
          ? { reasoningEffort: config.reasoningEffort }
          : {}),
      })
    : undefined
  if (providerID !== undefined && !providerConfig)
    throw new Error(`Failed to build provider config for "${providerID}"`)

  const product = await resolveSessionStartupProduct('mimo')
  if (!product)
    throw new Error('MiMo Code is unavailable: mimo is not installed or could not be started')

  // 阈值或窗口缺失时不下发：引擎按自身默认窗口与阈值处理。
  const compaction =
    config.contextCompactionPercent != null &&
    config.contextWindow != null &&
    config.contextWindow > 0
      ? {
          percent: config.contextCompactionPercent,
          contextWindow: config.contextWindow,
          productVersion: product.version,
        }
      : undefined

  let server: ServerInstance | undefined
  try {
    server = await createPerSessionServer('mimo', providerConfig ? [providerConfig] : [], {
      cwd: config.workdir,
      executable: product.executable,
      ...(providerConfig ? {} : { baseEnv: stripRuntimeProviderEnv(config.runtimeEnv) }),
      ...(config.systemPromptFile ? { instructions: [config.systemPromptFile] } : {}),
      ...(compaction ? { compaction } : {}),
    })
    await enableUnattendedMimoPermissions(server.url, config.workdir)
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })

    let opencodeSessionId: string | undefined
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.session.get({
          path: { id: config.runtimeSessionId },
          throwOnError: true,
        })
        opencodeSessionId = resumed.data?.id
        if (!opencodeSessionId) throw new Error('MiMo V1 session.get returned no session ID')
      } catch (error) {
        if (isMimoSessionNotFound(error)) {
          throw new RuntimeWorkerResumeInvalidError(
            'not_found',
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
        throw error
      }
    }

    if (!opencodeSessionId) {
      const created = await client.session.create({
        body: { title: `艺爪编程会话 ${config.sessionId}` },
        throwOnError: true,
      })
      opencodeSessionId = created.data?.id
      if (!opencodeSessionId) throw new Error('MiMo V1 session.create returned no session ID')
    }

    const info = providerID ? resolveProviderModelInfo(providerEnv) : undefined
    const contextWindow = info?.parsed?.contextWindow
    const session = new MimoRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      ...(providerConfig && info
        ? { model: { providerID: providerConfig.providerKey, modelID: info.modelID } }
        : {}),
      ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
      serverInstance: server,
    })
    server = undefined
    await session.ready()
    return session
  } catch (error) {
    const errors: unknown[] = [error]
    try {
      server?.close()
    } catch (cleanupError) {
      errors.push(cleanupError)
    }
    if (errors.length === 1) throw error
    throw new AggregateError(errors, 'MiMo V1 Worker startup cleanup failed')
  }
}

function isMimoSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { body?: unknown }
  if (!cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { name?: unknown }).name === 'NotFoundError'
}

/**
 * MiMo server 的运行时权限开关：无人值守时自动允许 permission ask。
 *
 * mimo 不读 opencode 的 `permission` config 键（`opencode-server.ts` 只给 opencode 写该键），
 * 无条件 ask 会让请求在无人值守下永久挂起。mimo server 提供两个独立开关：
 * - `skip-all` 自动允许普通 ask（如 `external_directory`）；
 * - `bash_delete` 是 forced-ask，`skip-all` 明确不覆盖；再开 `auto-approve-delete` 放行删除，
 *   否则带 `rm` 的命令会停在 `permission.asked` 直到会话超时。
 *
 * 任一开关失败或超时都抛错让 Worker startup fail-closed，不静默降级。
 */
export const MIMO_PERMISSION_TIMEOUT_MS = 5000

export async function enableUnattendedMimoPermissions(
  baseUrl: string,
  workdir: string,
): Promise<void> {
  await setMimoPermissionSwitch(baseUrl, workdir, 'skip-all')
  await setMimoPermissionSwitch(baseUrl, workdir, 'auto-approve-delete')
}

async function setMimoPermissionSwitch(
  baseUrl: string,
  workdir: string,
  name: string,
): Promise<void> {
  const url = new URL(`/permission/${name}`, baseUrl)
  url.searchParams.set('directory', workdir)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled: true }),
    signal: AbortSignal.timeout(MIMO_PERMISSION_TIMEOUT_MS),
  })
  if (!response.ok) {
    throw new Error(`MiMo permission/${name} failed: HTTP ${response.status}`)
  }
}
