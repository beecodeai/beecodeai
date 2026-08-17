import { PI_CODING_AGENT_VERSION } from '../../build-metadata'
import { parseModelWithContextWindow } from '../../services/model-utils'
import { taskSessionsDir } from '../../services/task-paths'

export interface ResolvedPiModel {
  provider: string
  modelId: string
  extraEnv: Record<string, string>
}

/** Pure daemon-safe Pi provider/model resolution; it does not load the Pi SDK adapter. */
export function resolvePiModel(env: Record<string, string>): ResolvedPiModel {
  const isDeepseekModel = (id: string) => id.toLowerCase().includes('deepseek')

  if (env.ANTHROPIC_AUTH_TOKEN) {
    const modelRaw = env.ANTHROPIC_MODEL
    if (!modelRaw) throw new Error('ANTHROPIC_AUTH_TOKEN is set but ANTHROPIC_MODEL is missing')
    if (!env.ANTHROPIC_BASE_URL?.trim()) throw new Error('ANTHROPIC_BASE_URL is required')
    const modelId = parseModelWithContextWindow(modelRaw)?.clean ?? modelRaw
    if (isDeepseekModel(modelId)) {
      return {
        provider: 'deepseek',
        modelId,
        extraEnv: {
          DEEPSEEK_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
          DEEPSEEK_BASE_URL: env.ANTHROPIC_BASE_URL,
        },
      }
    }
    return {
      provider: 'anthropic',
      modelId,
      extraEnv: {
        ANTHROPIC_API_KEY: env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_BASE_URL: env.ANTHROPIC_BASE_URL,
      },
    }
  }

  if (env.OPENAI_API_KEY) {
    const modelRaw = env.OPENAI_MODEL
    if (!modelRaw) throw new Error('OPENAI_API_KEY is set but OPENAI_MODEL is missing')
    if (!env.OPENAI_BASE_URL?.trim()) throw new Error('OPENAI_BASE_URL is required')
    const modelId = parseModelWithContextWindow(modelRaw)?.clean ?? modelRaw
    if (isDeepseekModel(modelId)) {
      return {
        provider: 'deepseek',
        modelId,
        extraEnv: {
          DEEPSEEK_API_KEY: env.OPENAI_API_KEY,
          DEEPSEEK_BASE_URL: env.OPENAI_BASE_URL,
        },
      }
    }
    return {
      provider: 'openai',
      modelId,
      extraEnv: {
        OPENAI_API_KEY: env.OPENAI_API_KEY,
        OPENAI_BASE_URL: env.OPENAI_BASE_URL,
      },
    }
  }

  throw new Error('No supported provider API key found. Set ANTHROPIC_AUTH_TOKEN or OPENAI_API_KEY')
}

export function piSessionDir(taskId: number): string {
  return `${taskSessionsDir(taskId)}/pi`
}

export async function getPiVersion(): Promise<string> {
  return PI_CODING_AGENT_VERSION
}
