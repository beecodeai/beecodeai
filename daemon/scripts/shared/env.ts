/**
 * 验收测试 / verify 脚本共享 ENV 读取工具
 *
 * 从 ACCEPTANCE_* 环境变量读取 API Key / Base URL / Model，
 * 映射为各 runtime / SDK 期望的 env var 名称。
 *
 * 3 套 API，每套 3 个配置项（9 ENV）：
 *
 *   ACCEPTANCE_ANTHROPIC_*          — Anthropic Messages API (Claude/Goose/KimiCode/QwenCode)
 *   ACCEPTANCE_OPENAI_*             — OpenAI Compatible API (CodeBuddy/OpenCode/MiMoCode)
 *   ACCEPTANCE_OPENAI_RESPONSE_*    — OpenAI Response API (Codex)
 *
 * 9 个配置项全部必填，不在代码中保留 Provider 默认值。
 */

export interface ProviderEnv {
  id: string
  env: Record<string, string>
}

function required(key: string): string {
  const value = process.env[key]
  if (!value) throw new Error(`Acceptance environment variable is missing: ${key}`)
  return value
}

export function loadAcceptanceEnv() {
  // ─── Anthropic Messages API ─────────────────────────────
  const anthropicKey = required('ACCEPTANCE_ANTHROPIC_API_KEY')
  const anthropicModel = required('ACCEPTANCE_ANTHROPIC_MODEL')
  const anthropic: ProviderEnv = {
    id: 'acc-anthropic',
    env: {
      ANTHROPIC_AUTH_TOKEN: anthropicKey,
      ANTHROPIC_BASE_URL: required('ACCEPTANCE_ANTHROPIC_BASE_URL'),
      ANTHROPIC_MODEL: anthropicModel,
      ANTHROPIC_DEFAULT_SONNET_MODEL: anthropicModel,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: anthropicModel.replace('pro', 'flash'),
      ANTHROPIC_DEFAULT_OPUS_MODEL: anthropicModel,
    },
  }

  // ─── OpenAI Compatible API ──────────────────────────────
  const openai: ProviderEnv = {
    id: 'acc-openai',
    env: {
      OPENAI_API_KEY: required('ACCEPTANCE_OPENAI_API_KEY'),
      OPENAI_BASE_URL: required('ACCEPTANCE_OPENAI_BASE_URL'),
      OPENAI_MODEL: required('ACCEPTANCE_OPENAI_MODEL'),
    },
  }

  // ─── OpenAI Response API (Codex) ────────────────────────
  const response: ProviderEnv = {
    id: 'acc-response',
    env: {
      OPENAI_API_KEY: required('ACCEPTANCE_OPENAI_RESPONSE_API_KEY'),
      OPENAI_BASE_URL: required('ACCEPTANCE_OPENAI_RESPONSE_BASE_URL'),
      OPENAI_MODEL: required('ACCEPTANCE_OPENAI_RESPONSE_MODEL'),
    },
  }

  return { anthropic, openai, response }
}
