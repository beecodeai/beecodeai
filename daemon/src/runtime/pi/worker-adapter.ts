import path from 'node:path'
import {
  createAgentSession,
  DefaultResourceLoader,
  getAgentDir,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent'
import { v7 } from 'uuid'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { buildImageReadGuardExtension } from './hooks'
import { PiRuntimeSession } from './PiRuntimeSession'

export type PiResumeInvalidReason = RuntimeWorkerResumeInvalidReason
export { RuntimeWorkerResumeInvalidError as PiResumeInvalidError }

interface ProviderMaterial {
  apiKey: string
  baseUrl: string
}

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createPiWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<PiRuntimeSession> {
  if (!config.provider || !config.modelId || !config.sessionDir) {
    throw new Error('Pi Worker start config is missing provider, modelId, or sessionDir')
  }

  const runtimeSessionId = config.runtimeSessionId ?? v7()
  try {
    const sessionManager = config.runtimeSessionId
      ? await openPersistedSession(config, runtimeSessionId)
      : SessionManager.create(config.workdir, config.sessionDir, { id: runtimeSessionId })
    const material = resolveProviderMaterial(config.provider, config.providerEnv ?? {})
    const modelRuntime = await ModelRuntime.create({
      authPath: path.join(config.sessionDir, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    })
    await modelRuntime.setRuntimeApiKey(config.provider, material.apiKey)
    modelRuntime.registerProvider(config.provider, {
      baseUrl: material.baseUrl,
      models: [
        {
          id: config.modelId,
          name: config.modelId,
          api: 'openai-completions',
          baseUrl: material.baseUrl,
          reasoning: true,
          input: ['text', 'image'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 1_000_000,
          maxTokens: 32_768,
        },
      ],
    })
    const model = modelRuntime.getModel(config.provider, config.modelId)
    if (!model) throw new Error(`Pi model not found: ${config.provider}/${config.modelId}`)

    const agentDir = getAgentDir()
    const settingsManager = SettingsManager.create(config.workdir, agentDir)
    const imageGuard = buildImageReadGuardExtension(config.modelId)
    const resourceLoader = new DefaultResourceLoader({
      cwd: config.workdir,
      agentDir,
      settingsManager,
      extensionFactories: imageGuard ? [imageGuard] : [],
      noExtensions: true,
      noPromptTemplates: true,
      noThemes: true,
      appendSystemPrompt: config.systemPrompt ? [config.systemPrompt] : [],
    })
    await resourceLoader.reload()

    const { session } = await createAgentSession({
      cwd: config.workdir,
      modelRuntime,
      model,
      sessionManager,
      settingsManager,
      resourceLoader,
    })
    return new PiRuntimeSession(config.sessionId, session, runtimeSessionId, {
      provider: config.provider,
      modelId: config.modelId,
    })
  } catch (error) {
    if (config.runtimeSessionId) {
      const reason = classifyPiResumeFailure(error)
      if (reason) {
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          error instanceof Error ? error.message : String(error),
          error,
        )
      }
    }
    throw error
  }
}

async function openPersistedSession(config: ResolvedWorkerConfig, runtimeSessionId: string) {
  const sessions = await SessionManager.list(config.workdir, config.sessionDir)
  const persisted = sessions.find((session) => session.id === runtimeSessionId)
  if (!persisted) {
    throw new RuntimeWorkerResumeInvalidError(
      'not_found',
      `Pi session not found: ${runtimeSessionId}`,
    )
  }
  return SessionManager.open(persisted.path, config.sessionDir, config.workdir)
}

function resolveProviderMaterial(provider: string, env: Record<string, string>): ProviderMaterial {
  const prefix = provider.toUpperCase()
  const apiKey = env[`${prefix}_API_KEY`]?.trim()
  const baseUrl = env[`${prefix}_BASE_URL`]?.trim()
  if (!apiKey || !baseUrl) {
    throw new Error(`Pi provider material is incomplete: ${provider}`)
  }
  return { apiKey, baseUrl }
}

export function classifyPiResumeFailure(error: unknown): PiResumeInvalidReason | undefined {
  if (error instanceof RuntimeWorkerResumeInvalidError) return error.reason
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase()
  if (/session[^\n]*(not found|does not exist)|no session[^\n]*found/.test(message)) {
    return 'not_found'
  }
  if (
    /corrupt|malformed|invalid json|parse error|unexpected token|not a valid pi session/.test(
      message,
    )
  ) {
    return 'corrupt'
  }
  if (/incompatible|unsupported session|session version|schema version/.test(message)) {
    return 'incompatible'
  }
  return undefined
}
