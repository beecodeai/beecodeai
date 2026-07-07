/**
 * RPC Handlers — Runtime 管理
 *
 * runtime/listModels：列出指定 Runtime 的内置模型
 */
import { parseInbound } from '../api-helpers'
import type { RpcHandler } from '../rpc'
import { BUILTIN_MODEL_RUNTIME_TYPES } from '../runtime/manager'
import { RuntimeListModelsParamsSchema } from '../schemas/wire-inbound/runtime'
import type { RuntimeListModelsResponse } from '../schemas/wire-outbound/runtime'

/** 不支持内置模型时的统一响应 */
const NOT_SUPPORTED: RuntimeListModelsResponse = {
  supported: false,
  loggedIn: false,
  account: null,
  models: [],
  emptyMessage: '当前 Runtime 不支持内置模型，请使用自配模型',
}

/** 未登录时的统一响应 */
const NOT_LOGGED_IN: RuntimeListModelsResponse = {
  supported: true,
  loggedIn: false,
  account: null,
  models: [],
  emptyMessage: '请先在终端执行 codebuddy login 登录，登录后可使用内置模型',
}

export const handleRuntimeListModels: RpcHandler<
  Record<string, unknown>,
  RuntimeListModelsResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound('runtime/listModels', RuntimeListModelsParamsSchema, rawParams)

  // 不支持的 runtime → 直接返回
  if (!BUILTIN_MODEL_RUNTIME_TYPES.has(params.runtime_type)) {
    return NOT_SUPPORTED
  }

  // ── CodeBuddy 路径 ──────────────────────────────────────────
  try {
    const { unstable_v2_createSession } = await import('@tencent-ai/agent-sdk')

    // 创建临时 session，仅用于查询可用模型列表
    const session = unstable_v2_createSession({
      cwd: process.cwd(),
      permissionMode: 'bypassPermissions',
      settingSources: ['user', 'project', 'local'],
    })

    try {
      await session.connect()

      // 获取原始模型列表（含 modelType 区分 built-in / enterprise）
      let rawModels: Array<{
        id: string
        name?: string
        description?: string
        modelType?: string
      }> = []
      try {
        rawModels = await session.getAvailableModelsRaw()
      } catch {
        // getAvailableModelsRaw 是 experimental API，可能不支持 → 降级
        const simplified = await session.getAvailableModels()
        rawModels = simplified.map((m) => ({
          id: m.modelId,
          name: m.name,
          description: m.description,
        }))
      }

      // 过滤内置模型（modelType === 'built-in' 或未标注 modelType 的模型）
      const builtinModels = rawModels.filter((m) => !m.modelType || m.modelType === 'built-in')

      // 构建模型列表，第一项为默认模型
      const models = [
        {
          value: '',
          displayName: '默认模型',
          description: '使用 CodeBuddy 登录后的默认模型',
        },
        ...builtinModels.map((m) => ({
          value: m.id,
          displayName: m.name || m.id,
          description: m.description || '',
        })),
      ]

      return {
        supported: true,
        loggedIn: true,
        account: null, // getAvailableModels 不返回账号信息
        models,
        emptyMessage: '',
      }
    } finally {
      try {
        session.close()
      } catch {
        // best-effort
      }
    }
  } catch (err) {
    // 区分 auth 错误和其他错误，避免误导用户
    const msg = err instanceof Error ? err.message : String(err)
    const lower = msg.toLowerCase()
    if (lower.includes('auth') || lower.includes('login') || lower.includes('unauthorized')) {
      return NOT_LOGGED_IN
    }
    return {
      supported: true,
      loggedIn: false,
      account: null,
      models: [],
      emptyMessage: `获取模型列表失败：${msg}`,
    }
  }
}
