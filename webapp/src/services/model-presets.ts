/**
 * Provider 模型配置 ENV 预设定义
 *
 * 6 个标准 key 分属 2 个 LLM 协议适配器，每个适配器 3 个角色化配置项：
 * 服务地址 / API 密钥 / 模型名。创建/编辑 Provider 时按协议分组固定显示，
 * 不可删除。provider-manager 按 ANTHROPIC_MODEL → OPENAI_MODEL 优先级取模型。
 *
 * placeholder 只用格式提示（如 https://...），不放具体品牌/模型名，避免误导与过时。
 */

import type { PresetEnvGroup, PresetEnvKey } from '@/components/env-kv-editor'

export const PROVIDER_PRESET_GROUPS: PresetEnvGroup[] = [
  {
    id: 'anthropic',
    title: 'Anthropic 协议',
    description: 'Claude 兼容接口',
    keys: [
      // Anthropic SDK 自动追加 /v1/messages，base 不要含 /v1（否则产生 /v1/v1/messages）
      { key: 'ANTHROPIC_BASE_URL', label: '服务地址', placeholder: 'https://...' },
      { key: 'ANTHROPIC_AUTH_TOKEN', label: 'API 密钥', type: 'password' },
      { key: 'ANTHROPIC_MODEL', label: '模型名' },
    ],
  },
  {
    id: 'openai',
    title: 'OpenAI 协议',
    description: 'OpenAI 兼容接口',
    keys: [
      // OpenAI SDK 不自动追加版本前缀，base 需含 /v1
      { key: 'OPENAI_BASE_URL', label: '服务地址', placeholder: 'https://.../v1' },
      { key: 'OPENAI_API_KEY', label: 'API 密钥', type: 'password' },
      { key: 'OPENAI_MODEL', label: '模型名' },
    ],
  },
]

/** 扁平预设 key 列表（由 groups 派生；供合并 env 等场景使用） */
export const PROVIDER_PRESET_KEYS: PresetEnvKey[] = PROVIDER_PRESET_GROUPS.flatMap((g) => g.keys)
