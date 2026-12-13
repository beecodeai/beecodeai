import { resolveProviderModelInfo } from '../../services/model-utils'
import {
  buildOpencodeProviderFromEnv,
  createPerSessionServer,
} from '../../services/opencode-server'
import { resolveSessionStartupProduct } from '../external-product'
import { stripRuntimeProviderEnv } from '../provider-env'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
} from '../worker/worker-protocol'
import { OpenCodeRuntimeSession } from './OpenCodeRuntimeSession'

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createOpenCodeWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<OpenCodeRuntimeSession> {
  const providerEnv = config.providerEnv
  if (!providerEnv) throw new Error('OpenCode Worker start config is missing providerEnv')
  // Builtin mode: no product provider attached; opencode uses its own auth and
  // configured default model.
  const providerID = config.modelProviderId
  const providerConfig = providerID
    ? buildOpencodeProviderFromEnv(providerID, providerEnv, {
        // 只有 OpenAI Chat 协议透传推理强度；anthropic/responses 的推理由引擎
        // 自身模型能力决定，写入无关选项会改变其默认行为。
        ...(config.modelApi === 'openai.chat' && config.reasoningEffort
          ? { reasoningEffort: config.reasoningEffort }
          : {}),
      })
    : undefined
  const modelInfo = providerID ? resolveProviderModelInfo(providerEnv) : undefined
  const contextWindow = modelInfo?.parsed?.contextWindow
  if (providerID !== undefined && (!providerConfig || !modelInfo))
    throw new Error(`Failed to resolve OpenCode provider/model for "${providerID}"`)

  const product = await resolveSessionStartupProduct('opencode')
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

  let server: { url: string; close(): void } | undefined
  try {
    server = await createPerSessionServer('opencode', providerConfig ? [providerConfig] : [], {
      cwd: config.workdir,
      executable: product.executable,
      ...(providerConfig ? {} : { baseEnv: stripRuntimeProviderEnv(config.runtimeEnv) }),
      ...(compaction ? { compaction } : {}),
    })
    const { createOpencodeClient } = await import('@opencode-ai/sdk')
    const client = createOpencodeClient({ baseUrl: server.url, directory: config.workdir })

    let opencodeSessionId: string
    if (config.runtimeSessionId) {
      try {
        const resumed = await client.session.get({
          path: { id: config.runtimeSessionId },
          throwOnError: true,
        })
        opencodeSessionId = requireSessionId(resumed.data, 'session.get')
      } catch (error) {
        if (isOpenCodeSessionNotFound(error)) {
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
        body: { title: `艺爪编程会话 ${config.sessionId}` },
        throwOnError: true,
      })
      opencodeSessionId = requireSessionId(created.data, 'session.create')
    }

    const session = new OpenCodeRuntimeSession({
      sessionId: config.sessionId,
      opencodeSessionId,
      client,
      ...(providerConfig && modelInfo
        ? { model: { modelID: modelInfo.modelID, providerID: providerConfig.providerKey } }
        : {}),
      ...(typeof contextWindow === 'number' && contextWindow > 0 ? { contextWindow } : {}),
      systemPrompt: config.systemPrompt,
      serverInstance: server,
    })
    server = undefined
    await session.ready()
    return session
  } catch (error) {
    try {
      server?.close()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'OpenCode V1 Worker startup cleanup failed')
    }
    throw error
  }
}

function requireSessionId(data: unknown, operation: string): string {
  if (!data || typeof data !== 'object' || typeof (data as { id?: unknown }).id !== 'string') {
    throw new Error(`OpenCode V1 ${operation} returned no session ID`)
  }
  return (data as { id: string }).id
}

function isOpenCodeSessionNotFound(error: unknown): boolean {
  if (!(error instanceof Error) || !error.cause || typeof error.cause !== 'object') return false
  const cause = error.cause as { body?: unknown }
  if (!cause.body || typeof cause.body !== 'object') return false
  return (cause.body as { name?: unknown }).name === 'NotFoundError'
}
