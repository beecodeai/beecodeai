/**
 * RPC Handlers — Runtime 管理
 *
 * runtime/listModels：列出指定 Runtime 的内置模型
 *
 * CodeBuddy 内置模型查询需要启动 CLI 进程（~1.4s），通过 TTL 缓存将后续请求降到 <1ms。
 */
import { join } from 'node:path'
import { LRUCache } from 'lru-cache'
import { parseInbound } from '../api-helpers'
import { getBeecodeaiDir } from '../env-config'
import type { RpcHandler } from '../rpc'
import { RpcError } from '../rpc'
import { resolveCodeBuddyLaunch } from '../runtime/codebuddy/launch'
import { resolveExternalProduct } from '../runtime/external-product'
import { BUILTIN_MODEL_RUNTIME_TYPES, getRuntimeManager } from '../runtime/manager'
import {
  RuntimeInfoParamsSchema,
  RuntimeInstallParamsSchema,
  RuntimeListModelsParamsSchema,
} from '../schemas/wire-inbound/runtime'
import { RuntimeInfoSchema } from '../schemas/wire-outbound/daemon'
import type {
  RuntimeListModelsResponse,
  ToolInstallResponse,
} from '../schemas/wire-outbound/runtime'
import { getToolInstaller, isInstallableRuntimeType } from '../services/tool-installer'

/** 内置模型列表缓存 TTL（10 分钟） */
const MODEL_LIST_CACHE_TTL_MS = 10 * 60 * 1000

/** 不支持内置模型时的统一响应 */
const NOT_SUPPORTED: RuntimeListModelsResponse = {
  supported: false,
  loggedIn: false,
  account: null,
  items: [],
  emptyMessage: '当前 Runtime 不支持内置模型，请使用自配模型',
}

/** 未登录时的统一响应 */
const NOT_LOGGED_IN: RuntimeListModelsResponse = {
  supported: true,
  loggedIn: false,
  account: null,
  items: [],
  emptyMessage: '请先在终端执行 codebuddy login 登录，登录后可使用内置模型',
}

/**
 * 内置模型列表 TTL 缓存。
 *
 * 按 runtimeType 缓存 RuntimeListModelsResponse。内置模型列表极少变化
 * （只在 CLI 升级或订阅变更时），10 分钟 TTL 足够覆盖用户单次使用 session。
 */
const modelListCache = new LRUCache<string, RuntimeListModelsResponse>({
  max: 10,
  ttl: MODEL_LIST_CACHE_TTL_MS,
})

export const handleRuntimeListModels: RpcHandler<
  Record<string, unknown>,
  RuntimeListModelsResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound('daemon/runtime/models', RuntimeListModelsParamsSchema, rawParams)

  // 不支持的 runtime → 直接返回
  if (!BUILTIN_MODEL_RUNTIME_TYPES.has(params.runtimeType)) {
    return NOT_SUPPORTED
  }

  // TTL 缓存命中 → 直接返回
  const cached = modelListCache.get(params.runtimeType)
  if (cached) {
    return cached
  }

  // ── CodeBuddy 路径 ──────────────────────────────────────────
  try {
    const runtimeProduct = await resolveExternalProduct('codebuddy')
    if (!runtimeProduct) {
      return {
        supported: true,
        loggedIn: false,
        account: null,
        items: [],
        emptyMessage: 'CodeBuddy 未安装或无法启动',
      }
    }
    const launch = resolveCodeBuddyLaunch(
      runtimeProduct.executable,
      join(getBeecodeaiDir(), 'codebuddy-executables', 'model-list'),
    )
    const { unstable_v2_createSession } = await import('@tencent-ai/agent-sdk')

    // 创建临时 session，仅用于查询可用模型列表
    const session = unstable_v2_createSession({
      cwd: process.cwd(),
      pathToCodebuddyCode: launch.path,
      ...(launch.executable ? { executable: launch.executable } : {}),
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

      const result: RuntimeListModelsResponse = {
        supported: true,
        loggedIn: true,
        account: null, // getAvailableModels 不返回账号信息
        items: models,
        emptyMessage: '',
      }

      // 成功结果写入缓存
      modelListCache.set(params.runtimeType, result)

      return result
    } finally {
      try {
        session.close()
      } catch {
        // best-effort
      }
    }
  } catch (err) {
    // 区分 auth 错误和其他错误，避免误导用户
    // 错误结果不缓存（下次重试可能成功）
    const msg = err instanceof Error ? err.message : String(err)
    const lower = msg.toLowerCase()
    if (lower.includes('auth') || lower.includes('login') || lower.includes('unauthorized')) {
      return NOT_LOGGED_IN
    }
    return {
      supported: true,
      loggedIn: false,
      account: null,
      items: [],
      emptyMessage: `获取模型列表失败：${msg}`,
    }
  }
}

/** 清空模型列表缓存（测试用） */
export function clearModelListCache(): void {
  modelListCache.clear()
}

export const handleRuntimeInfo: RpcHandler<Record<string, unknown>, unknown> = async (
  _ctx,
  rawParams,
) => {
  parseInbound('daemon/runtime/runtimeInfo', RuntimeInfoParamsSchema, rawParams)
  const installer = getToolInstaller()
  const items = await Promise.all(
    (await getRuntimeManager().listRuntimeInfos()).map(async (info) => {
      if (!isInstallableRuntimeType(info.type)) {
        return { ...info, installable: false, installing: false }
      }
      const status = installer.getState(info.type)
      return {
        ...info,
        installable: installer.isSupported(info.type),
        installing: status.installing,
        ...(status.error ? { error: status.error } : {}),
      }
    }),
  )
  return { items: RuntimeInfoSchema.array().parse(items) }
}

export const handleRuntimeInstall: RpcHandler<
  Record<string, unknown>,
  ToolInstallResponse
> = async (_ctx, rawParams) => {
  const params = parseInbound('daemon/runtime/install', RuntimeInstallParamsSchema, rawParams)
  if (!isInstallableRuntimeType(params.runtimeType)) {
    throw new RpcError('InvalidParams', '内嵌 Runtime 无需单独安装')
  }
  return getToolInstaller().install(params.runtimeType)
}
