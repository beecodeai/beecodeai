import type { ClientSideConnection } from '@agentclientprotocol/sdk'
import { resolveSessionStartupProduct } from '../external-product'
import {
  type ResolvedWorkerConfig,
  RuntimeWorkerResumeInvalidError,
  type RuntimeWorkerResumeInvalidReason,
} from '../worker/worker-protocol'
import { AntigravityRuntimeSession } from './AntigravityRuntimeSession'
import { createAntigravityConnection } from './client-connection'
import {
  ANTIGRAVITY_EXECUTABLE,
  type AntigravityModelSelection,
  parseAntigravityModelSelection,
  resolveAntigravityEnvironment,
} from './config'
import {
  ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
  ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
  terminateAntigravityProcess,
  withAntigravityTimeout,
} from './process-cleanup'

type ConfigOptions = Array<Record<string, unknown>>

export interface AntigravityConfigControl {
  setSessionConfigOption(params: {
    sessionId: string
    configId: string
    value: string
  }): Promise<{ configOptions?: unknown }>
}

export interface AntigravityRequestedModel {
  /** Provider 路径：用户选的模型（可能是 family 或 family-effort slug）。 */
  modelId?: string
  /** 内置路径：ACP model 家族原值，不做 variant slug 解析。 */
  builtinModel?: string
  reasoningEffort?: string
}

/** provider 路径沿用 plan.modelId；内置模型使用 Worker 下传的 builtinModel（原值）。 */
export function resolveAntigravityRequestedModel(
  planModelId: string | undefined,
  builtinModel: string | undefined,
  reasoningEffort: string | undefined,
): AntigravityRequestedModel {
  const providerModel = planModelId?.trim()
  const builtin = builtinModel?.trim()
  if (!providerModel && !builtin) return {}
  const effort = reasoningEffort?.trim()
  return {
    ...(providerModel ? { modelId: providerModel } : { builtinModel: builtin }),
    ...(effort ? { reasoningEffort: effort } : {}),
  }
}

function asConfigOptions(value: unknown): ConfigOptions {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => isRecord(item))
    : []
}

function findConfigOption(options: ConfigOptions, id: string): Record<string, unknown> | undefined {
  return options.find((option) => option.id === id)
}

function optionValues(option: Record<string, unknown>): string[] {
  if (!Array.isArray(option.options)) return []
  return option.options
    .map((item) => (isRecord(item) && typeof item.value === 'string' ? item.value : undefined))
    .filter((value): value is string => value !== undefined)
}

function assertAllowedValue(value: string, label: string, available: string[]): void {
  if (!available.includes(value)) {
    throw new Error(
      `Google Antigravity 不支持${label}「${value}」；可选值：${available.length > 0 ? available.join('、') : '无'}`,
    )
  }
}

/**
 * 应用模型 / reasoning effort 到 ACP 会话：只用 session/new 或 resume 返回的 configOptions，
 * 不硬编码模型列表；非法值直接结构化报错并列出可选值。
 */
export async function applyAntigravityModelConfig(
  conn: AntigravityConfigControl,
  sessionId: string,
  initialConfigOptions: ConfigOptions,
  requested: AntigravityRequestedModel,
): Promise<AntigravityModelSelection | undefined> {
  let configOptions = initialConfigOptions
  const rawModelId = requested.modelId?.trim()
  const rawBuiltinModel = requested.builtinModel?.trim()
  const explicitEffort = requested.reasoningEffort?.trim() || undefined
  let selection: AntigravityModelSelection | undefined

  if (rawModelId) {
    selection = parseAntigravityModelSelection(rawModelId, explicitEffort)
  } else if (rawBuiltinModel) {
    // 内置模型是 ACP model 家族原值，不走 provider 的 variant slug 解析。
    selection = { family: rawBuiltinModel, ...(explicitEffort ? { effort: explicitEffort } : {}) }
  }
  if (selection) {
    const modelOption = findConfigOption(configOptions, 'model')
    if (!modelOption) throw new Error('Google Antigravity 会话未返回模型配置项，无法设置模型')
    const models = optionValues(modelOption)
    assertAllowedValue(selection.family, '模型', models)
    if (modelOption.currentValue !== selection.family) {
      const response = await withAntigravityTimeout(
        conn.setSessionConfigOption({
          sessionId,
          configId: 'model',
          value: selection.family,
        }),
        'session/set_config_option(model)',
        ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
      )
      configOptions = asConfigOptions(response.configOptions)
    }
  }

  const effort = selection?.effort ?? explicitEffort
  if (effort) {
    const thoughtOption = findConfigOption(configOptions, 'thought_level')
    const familyLabel = selection?.family ? `模型 ${selection.family} 的 ` : ''
    if (!thoughtOption)
      throw new Error(`Google Antigravity ${familyLabel}不支持 reasoning effort「${effort}」`)
    const levels = optionValues(thoughtOption)
    assertAllowedValue(effort, `${familyLabel}reasoning effort`, levels)
    if (thoughtOption.currentValue !== effort) {
      const response = await withAntigravityTimeout(
        conn.setSessionConfigOption({
          sessionId,
          configId: 'thought_level',
          value: effort,
        }),
        'session/set_config_option(thought_level)',
        ANTIGRAVITY_ACP_REQUEST_TIMEOUT_MS,
      )
      configOptions = asConfigOptions(response.configOptions)
    }
  }

  const modelOption = findConfigOption(configOptions, 'model')
  const currentFamily =
    typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : selection?.family
  if (!currentFamily) return selection
  return {
    family: currentFamily,
    ...(effort ? { effort } : {}),
  }
}

function classifyResumeInvalid(error: unknown): RuntimeWorkerResumeInvalidReason | undefined {
  if (!isRecord(error)) return undefined
  const message =
    typeof error.message === 'string'
      ? error.message
      : typeof error.data === 'string'
        ? error.data
        : ''
  if (error.code === -32603 && message.startsWith('Failed to read session')) return 'not_found'
  if (error.code === -32002 && message.startsWith('Session not found:')) return 'not_found'
  return undefined
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  if (isRecord(error) && typeof error.message === 'string') return error.message
  return String(error)
}

async function createOrResumeSession(
  conn: ClientSideConnection,
  config: ResolvedWorkerConfig,
): Promise<{ runtimeSessionId: string; configOptions: ConfigOptions }> {
  if (config.runtimeSessionId) {
    try {
      const response = await withAntigravityTimeout(
        conn.resumeSession({
          sessionId: config.runtimeSessionId,
          cwd: config.workdir,
          mcpServers: [],
        }),
        'session/resume',
        ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
      )
      return {
        runtimeSessionId: config.runtimeSessionId,
        configOptions: asConfigOptions(response.configOptions),
      }
    } catch (error) {
      const reason = classifyResumeInvalid(error)
      if (reason)
        throw new RuntimeWorkerResumeInvalidError(
          reason,
          `Google Antigravity 会话 ${config.runtimeSessionId} 无法恢复：${errorMessage(error)}`,
          error,
        )
      throw new Error(`Google Antigravity 恢复会话失败：${errorMessage(error)}`, { cause: error })
    }
  }

  const meta = config.systemPrompt
    ? { _meta: { antigravity: { systemPrompt: { append: config.systemPrompt } } } }
    : {}
  try {
    const response = await withAntigravityTimeout(
      conn.newSession({ cwd: config.workdir, mcpServers: [], ...meta }),
      'session/new',
      ANTIGRAVITY_ACP_STARTUP_TIMEOUT_MS,
    )
    if (!response.sessionId) throw new Error('session/new 未返回 sessionId')
    return {
      runtimeSessionId: response.sessionId,
      configOptions: asConfigOptions(response.configOptions),
    }
  } catch (error) {
    const message = errorMessage(error)
    const hint = /auth|login|sign in|credential/i.test(message)
      ? '（请先登录 Google 账号，或为 Agent 配置 Gemini API Key）'
      : ''
    throw new Error(`Google Antigravity 创建会话失败：${message}${hint}`, { cause: error })
  }
}

/** Loaded only after the managed Worker receives its bootstrap config. */
export async function createAntigravityWorkerSession(
  config: ResolvedWorkerConfig,
): Promise<AntigravityRuntimeSession> {
  const plan = resolveAntigravityEnvironment({
    runtimeEnv: config.runtimeEnv,
    ...(config.providerEnv ? { providerEnv: config.providerEnv } : {}),
    ...(config.contextCompactionPercent === undefined
      ? {}
      : { contextCompactionPercent: config.contextCompactionPercent }),
  })
  const product = await resolveSessionStartupProduct(ANTIGRAVITY_EXECUTABLE)
  if (!product) throw new Error('Google Antigravity 不可用：未安装 agy，或无法在部署环境中启动')

  const connection = await createAntigravityConnection({
    executable: product.executable,
    env: plan.env,
    authMethod: plan.authMethod,
    workdir: config.workdir,
  })
  try {
    const { runtimeSessionId, configOptions } = await createOrResumeSession(connection.conn, config)
    const modelSelection = await applyAntigravityModelConfig(
      connection.conn as unknown as AntigravityConfigControl,
      runtimeSessionId,
      configOptions,
      resolveAntigravityRequestedModel(plan.modelId, config.builtinModel, config.reasoningEffort),
    )
    return new AntigravityRuntimeSession({
      sessionId: config.sessionId,
      runtimeSessionId,
      conn: connection.conn,
      proc: connection.proc,
      onUpdate: (handler) => connection.onUpdate(handler),
      ...(modelSelection?.family ? { initialModel: modelSelection.family } : {}),
    })
  } catch (error) {
    try {
      await terminateAntigravityProcess(connection.proc)
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'Antigravity Worker 启动失败且清理失败')
    }
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
