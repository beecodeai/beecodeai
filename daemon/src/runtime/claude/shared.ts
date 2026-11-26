import { parseModelWithContextWindow } from '../../services/model-utils'

/** Claude Code only honors the literal [1m] suffix; this is the only declared window the engine recognizes. */
const CLAUDE_ENGINE_1M_WINDOW = 1_000_000

/**
 * 把产品模型名适配成 Claude Code 能理解的写法，并返回引擎真正认可的窗口。
 *
 * Claude Code 只认 `[1m]`：其余产品后缀（`[128k]`、`[700k]`、`[2m]` ...）不会被引擎
 * 当成窗口，反而会被当成模型名发给 Provider。因此只有 1M 声明会转成 `[1m]` 并作为
 * 引擎窗口返回；其他后缀一律剥离，窗口返回 undefined（由引擎自己决定）。
 */
export function resolveClaudeEngineModel(raw: string | undefined): {
  model: string | undefined
  contextWindow: number | undefined
} {
  const parsed = parseModelWithContextWindow(raw)
  if (!parsed) return { model: raw, contextWindow: undefined }
  if (parsed.contextWindow === CLAUDE_ENGINE_1M_WINDOW) {
    return { model: `${parsed.clean}[1m]`, contextWindow: CLAUDE_ENGINE_1M_WINDOW }
  }
  return { model: parsed.clean, contextWindow: undefined }
}

const CLAUDE_PROVIDER_ENV_KEYS = new Set([
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_MODEL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_MODEL',
  'CLAUDE_CODE_OAUTH_TOKEN',
])

/** Keeps host provider credentials out of the Worker process environment. */
export function stripClaudeProviderEnv(env: Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !CLAUDE_PROVIDER_ENV_KEYS.has(key)),
  )
}
