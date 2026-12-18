import { isSessionNotFoundError } from '@opencode/client'
import { resolveProviderModelInfo } from '../../services/model-utils'
import { buildOpencodeProviderFromEnv } from '../../services/opencode-server'
import {
  createOpenCodeV2Client,
  createOpenCodeV2Server,
  type OpenCodeV2ServerInstance,
} from '../../services/opencode-v2-server'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'
import { resolveOpenCodeSessionProduct } from './product'

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createOpenCodeWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<OpenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('OpenCode Worker start config is missing providerEnv')
  // Builtin mode: no product provider attached; OpenCode uses its own auth and
  // configured default model.
  const providerID = config.modelProviderId
  const providerConfig = providerID
    ? buildOpencodeProviderFromEnv(providerID, providerEnv, {
        // 只有 OpenAI Chat 协议透传推理强度；anthropic 的推理由引擎模型能力决定。
        ...(config.modelApi === 'openai.chat' && config.reasoningEffort
          ? { reasoningEffort: config.reasoningEffort }
          : {}),
      })
    : undefined
  const modelInfo = providerID ? resolveProviderModelInfo(providerEnv) : undefined
  const contextWindow = modelInfo?.parsed?.contextWindow
  if (providerID !== undefined && (!providerConfig || !modelInfo))
    throw new Error(`Failed to resolve OpenCode provider/model for "${providerID}"`)

  // 解析桌面版内置 CLI 或 PATH CLI；只接受 OpenCode v2（旧 v1 在此抛出版本门槛错误）。
  const product = await resolveOpenCodeSessionProduct()
  if (!product)
    throw new Error('OpenCode is unavailable: opencode is not installed or could not be started')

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

  let server: OpenCodeV2ServerInstance | undefined
  try {
    server = await createOpenCodeV2Server({
      executable: product.executable,
      cwd: config.workdir,
      providers: providerConfig ? [providerConfig] : [],
      ...(config.systemPromptFile ? { systemPromptFile: config.systemPromptFile } : {}),
      ...(providerConfig ? {} : { baseEnv: stripRuntimeProviderEnv(config.runtimeEnv) }),
      ...(compaction ? { compaction } : {}),
    })
    const client = createOpenCodeV2Client(server)
    let opencodeSessionId: string
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.session.get({ sessionID: config.runtimeSessionId })
        opencodeSessionId = resumed.id
        if (!opencodeSessionId) throw new Error('OpenCode v2 session.get returned no session ID')
      } catch (error) {
        if (isSessionNotFoundError(error)) {
          throw new RuntimeWorkerResumeInvalidError(
            'not_found',
            error instanceof Error ? error.message : String(error),
            error,
          )
        }
        throw error
      }
    } else {
      const created = await client.session.create({
        title: `艺爪编程会话 ${config.sessionId}`,
        location: { directory: config.workdir },
        ...(providerConfig && modelInfo
          ? { model: { id: modelInfo.modelID, providerID: providerConfig.providerKey } }
          : {}),
      })
      opencodeSessionId = created.id
      if (!opencodeSessionId) throw new Error('OpenCode v2 session.create returned no session ID')
    }

    const session = new OpenCodeRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      ...(providerConfig && modelInfo
        ? { model: { providerID: providerConfig.providerKey, modelID: modelInfo.modelID } }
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
    throw new AggregateError(errors, 'OpenCode v2 Worker startup cleanup failed')
  }
}
