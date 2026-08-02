/**
 * CodeBuddy Runtime 共享逻辑
 *
 * resolveCodeBuddyEnv 从 provider env 提取 CodeBuddy 配置。
 *
 * CodeBuddy SDK 仅支持 OpenAI Chat Completions API 格式。
 * 只接受 CODEBUDDY_* 和 OPENAI_* 配置；不使用 ANTHROPIC_*（不同协议家族）。
 */

import { parseModelWithContextWindow } from '../../services/model-utils'

/** CodeBuddy SDK 需要的最小配置 */
export interface CodeBuddyEnv {
  apiKey: string
  baseUrl: string
  cleanModel: string
}

/**
 * Removes provider configuration from the environment inherited by a CodeBuddy Worker.
 * A self-configured provider travels through the session-private settings payload instead.
 */
export function stripCodeBuddyProviderEnv(env: Record<string, string>): Record<string, string> {
  const providerKeys = new Set([
    'CODEBUDDY_API_KEY',
    'CODEBUDDY_BASE_URL',
    'CODEBUDDY_MODEL',
    'OPENAI_API_KEY',
    'OPENAI_BASE_URL',
    'OPENAI_MODEL',
    'ANTHROPIC_AUTH_TOKEN',
    'ANTHROPIC_BASE_URL',
  ])
  return Object.fromEntries(Object.entries(env).filter(([key]) => !providerKeys.has(key)))
}

/**
 * 从 provider env 解析 CodeBuddy 所需的环境变量。
 *
 * 优先级：CODEBUDDY_* > OPENAI_*。ANTHROPIC_* 只用于错误诊断，不做 fallback。
 *
 * 内置模式：当 apiKey 和 baseUrl 均为空时，使用 CodeBuddy 登录态的内置模型。
 * 此时只需 model 名（可选，为空则使用默认模型）。自配模式下 apiKey/baseUrl/model 三者缺一不可。
 */
export function resolveCodeBuddyEnv(providerEnv: Record<string, string>): CodeBuddyEnv {
  const hasAnthropic = !!(
    providerEnv.ANTHROPIC_AUTH_TOKEN?.trim() || providerEnv.ANTHROPIC_BASE_URL?.trim()
  )

  const apiKey = providerEnv.CODEBUDDY_API_KEY?.trim() || providerEnv.OPENAI_API_KEY?.trim() || ''
  const baseUrl =
    providerEnv.CODEBUDDY_BASE_URL?.trim() || providerEnv.OPENAI_BASE_URL?.trim() || ''

  // 内置模式：无 apiKey 且无 baseUrl → 使用 CodeBuddy 登录态的内置模型
  // 但 Anthropic 配置的 provider 不能用于 CodeBuddy（协议不兼容），需报错
  if (!apiKey && !baseUrl) {
    if (hasAnthropic) {
      throw new Error(
        'CodeBuddyRuntime: provider is Anthropic-compatible, but CodeBuddy requires ' +
          'an OpenAI-compatible provider (CODEBUDDY_API_KEY / OPENAI_API_KEY). ' +
          'Use an OpenAI-compatible provider instead.',
      )
    }
    const modelRaw = providerEnv.CODEBUDDY_MODEL?.trim() || providerEnv.OPENAI_MODEL?.trim() || ''
    const cleanModel = modelRaw ? (parseModelWithContextWindow(modelRaw)?.clean ?? modelRaw) : ''
    return { apiKey: '', baseUrl: '', cleanModel }
  }

  if (!apiKey) {
    if (hasAnthropic) {
      throw new Error(
        'CodeBuddyRuntime: provider is Anthropic-compatible, but CodeBuddy requires ' +
          'an OpenAI-compatible provider (CODEBUDDY_API_KEY / OPENAI_API_KEY). ' +
          'Use an OpenAI-compatible provider instead.',
      )
    }
    throw new Error(
      'CodeBuddyRuntime: CODEBUDDY_API_KEY (or OPENAI_API_KEY) is required in provider env',
    )
  }

  if (!baseUrl) {
    if (hasAnthropic) {
      throw new Error(
        'CodeBuddyRuntime: provider is Anthropic-compatible, but CodeBuddy requires ' +
          'an OpenAI-compatible provider (CODEBUDDY_BASE_URL / OPENAI_BASE_URL). ' +
          'Use an OpenAI-compatible provider instead.',
      )
    }
    throw new Error(
      'CodeBuddyRuntime: CODEBUDDY_BASE_URL (or OPENAI_BASE_URL) is required in provider env. ' +
        'CodeBuddy uses OpenAI API format.',
    )
  }

  const modelRaw = providerEnv.CODEBUDDY_MODEL?.trim() || providerEnv.OPENAI_MODEL?.trim() || ''
  if (!modelRaw) {
    throw new Error(
      'CodeBuddyRuntime: CODEBUDDY_MODEL (or OPENAI_MODEL) is required in provider env',
    )
  }
  const parsed = parseModelWithContextWindow(modelRaw)
  const cleanModel = parsed?.clean ?? modelRaw

  return { apiKey, baseUrl, cleanModel }
}
