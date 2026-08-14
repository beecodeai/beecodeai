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
 * API Key 必填，Base URL 和 Model 有默认值。
 * 与 production acceptance provider profiles 的 getProviders() 保持默认值一致。
 */

export interface ProviderEnv {
  id: string
  env: Record<string, string>
}

function read(key: string, fallback: string): string {
  return process.env[key] || fallback
}

export function loadAcceptanceEnv() {
  // ─── Anthropic Messages API ─────────────────────────────
  const anthropicKey = read('ACCEPTANCE_ANTHROPIC_API_KEY', '')
  const anthropicModel = read('ACCEPTANCE_ANTHROPIC_MODEL', 'deepseek-v4-pro[1m]')
  const anthropic: ProviderEnv = {
    id: 'acc-anthropic',
    env: {
      ANTHROPIC_AUTH_TOKEN: anthropicKey,
      ANTHROPIC_BASE_URL: read(
        'ACCEPTANCE_ANTHROPIC_BASE_URL',
        'https://api.deepseek.com/anthropic',
      ),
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
      OPENAI_API_KEY: read('ACCEPTANCE_OPENAI_API_KEY', ''),
      OPENAI_BASE_URL: read('ACCEPTANCE_OPENAI_BASE_URL', 'https://api.deepseek.com/v1'),
      OPENAI_MODEL: read('ACCEPTANCE_OPENAI_MODEL', 'deepseek-v4-pro[1m]'),
    },
  }

  // ─── OpenAI Response API (Codex) ────────────────────────
  const response: ProviderEnv = {
    id: 'acc-response',
    env: {
      OPENAI_API_KEY: read('ACCEPTANCE_OPENAI_RESPONSE_API_KEY', ''),
      OPENAI_BASE_URL: read(
        'ACCEPTANCE_OPENAI_RESPONSE_BASE_URL',
        'https://token-plan-cn.xiaomimimo.com/v1',
      ),
      OPENAI_MODEL: read('ACCEPTANCE_OPENAI_RESPONSE_MODEL', 'mimo-v2.5-pro[1m]'),
    },
  }

  return { anthropic, openai, response }
}
