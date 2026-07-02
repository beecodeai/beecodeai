/**
 * Provider 模型配置 ENV 预设 key 定义
 *
 * 6 个标准 key，创建/编辑 Provider 时固定显示，不可删除。
 */

import type { PresetEnvKey } from '@/components/env-kv-editor'

export const PROVIDER_PRESET_KEYS: PresetEnvKey[] = [
  { key: 'ANTHROPIC_BASE_URL', placeholder: 'https://api.anthropic.com' },
  { key: 'ANTHROPIC_AUTH_TOKEN', placeholder: 'sk-...' },
  { key: 'ANTHROPIC_MODEL', placeholder: 'mimo-v2.5-pro[1m]' },
  { key: 'OPENAI_BASE_URL', placeholder: 'https://api.openai.com/v1' },
  { key: 'OPENAI_API_KEY', placeholder: 'sk-...' },
  { key: 'OPENAI_MODEL', placeholder: 'mimo-v2.5-pro[1m]' },
]
