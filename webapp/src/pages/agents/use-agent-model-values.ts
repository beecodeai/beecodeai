/**
 * Agent 表单的模型字段值与候选：模型、接口协议、推理强度、模式、上下文压缩阈值。
 *
 * 创建态与编辑态共用；候选按「目标电脑 + 编程引擎」加载（目标选择见 use-agent-form-target.ts）。
 */
import { useCallback, useRef, useState } from 'react'
import type { ModelSelectValue } from '@/components/model-selector'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import type { ToolsMode } from '@/lib/tools-mode-labels'
import { getClient } from '@/services/agent-client'
import type { AgentConfig } from '@/services/agent-store'
import { type ProviderConfig, useProviderStore } from '@/services/provider-store'
import { normalizeCompactionPercent, resolveCompactionBounds } from './form-compaction'
import { getRuntimeErrorMessage } from './form-runtime-error'

/** 推荐项排第一；推荐不在有效列表（如运行时不支持）时原样返回。 */
function promoteRecommended(
  list: ModelApi[],
  recommended: ModelApi | null | undefined,
): ModelApi[] {
  if (!recommended || !list.includes(recommended)) return list
  return [recommended, ...list.filter((api) => api !== recommended)]
}

interface AgentModelValuesInput {
  isEdit: boolean
  agent: AgentConfig | undefined
  copySource: AgentConfig | undefined
  /** 目标电脑：编辑态取已保存的 computerId，创建态取本地选择。 */
  computerId: number | undefined
  /** 目标编程引擎：编辑态取已保存的 runtimeType，创建态取本地选择。 */
  runtimeType: string
  /** 编辑态引擎元数据是否可用：不可用时不拉模型候选。 */
  editRuntimeAvailable: boolean
  /** 引擎状态或引擎列表是否在加载：用于模型字段的「加载中」展示。 */
  runtimeInfoLoading: boolean
  targetOwnerId: number | undefined
  myUserId: number | undefined
  isSuperAdmin: boolean
}

export function useAgentModelValues({
  isEdit,
  agent,
  copySource,
  computerId,
  runtimeType,
  editRuntimeAvailable,
  runtimeInfoLoading,
  targetOwnerId,
  myUserId,
  isSuperAdmin,
}: AgentModelValuesInput) {
  const providers = useProviderStore((state) => state.providers)

  const [modelValue, setModelValue] = useState<ModelSelectValue>(() => {
    const source = agent ?? copySource
    return source?.providerId
      ? {
          type: 'provider',
          providerId: source.providerId,
          modelId: source.modelId,
          builtinModel: '',
        }
      : {
          type: 'builtin',
          providerId: null,
          modelId: null,
          builtinModel: source?.builtinModel ?? '',
        }
  })
  const [providerId, setProviderId] = useState<number | null>(() => agent?.providerId ?? null)
  const [builtinModel, setBuiltinModel] = useState(() => agent?.builtinModel ?? '')
  const [modelId, setModelId] = useState<string | null>(() => agent?.modelId ?? null)
  const [modelApi, setModelApi] = useState<ModelApi | null>(
    () => agent?.modelApi ?? copySource?.modelApi ?? null,
  )
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(
    () => agent?.reasoningEffort ?? copySource?.reasoningEffort ?? null,
  )
  const [toolsMode, setToolsMode] = useState<ToolsMode | null>(
    () => agent?.toolsMode ?? copySource?.toolsMode ?? null,
  )
  const [contextCompactionPercent, setContextCompactionPercent] = useState<number | null>(
    () => agent?.contextCompactionPercent ?? copySource?.contextCompactionPercent ?? null,
  )
  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  // 候选顺序即默认：DSH 是 PTC，Pi 是标准模式。未选过的 Agent（null）按该默认展示与比较。
  const defaultToolsMode = modelOptions?.toolsModes?.[0] ?? null
  const effectiveToolsMode = toolsMode ?? defaultToolsMode
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [modelOptionsError, setModelOptionsError] = useState('')
  const [builtinLoginOpen, setBuiltinLoginOpen] = useState(false)
  const [modelPickerSignal, setModelPickerSignal] = useState(0)
  const modelRequestGeneration = useRef(0)
  const createModelRequestGeneration = useRef(0)

  const fetchCreateBuiltinModels = useCallback(
    async (targetComputerId: number, rt: string, preserveSelection = false) => {
      const generation = ++createModelRequestGeneration.current
      setModelOptions(null)
      setModelOptionsError('')
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const info = await client.agent.modelOptions({
          computerId: targetComputerId,
          runtimeType: rt,
        })
        if (generation !== createModelRequestGeneration.current) return
        setModelOptions(info)
        setModelOptionsError('')
        if (!preserveSelection) {
          setReasoningEffort(info.reasoningEfforts[0] ?? null)
          setToolsMode(info.toolsModes?.[0] ?? null)
        }
      } catch (cause) {
        if (generation !== createModelRequestGeneration.current) return
        setModelOptionsError(getRuntimeErrorMessage(cause))
      } finally {
        if (generation === createModelRequestGeneration.current) setLoadingBuiltinModels(false)
      }
    },
    [],
  )

  const fetchEditBuiltinModels = useCallback(
    async (
      targetComputerId: number,
      targetRuntimeType: string,
    ): Promise<AgentModelOptions | null> => {
      const generation = ++modelRequestGeneration.current
      if (!editRuntimeAvailable) {
        setModelOptions(null)
        setLoadingBuiltinModels(false)
        return null
      }
      setLoadingBuiltinModels(true)
      setModelOptionsError('')
      try {
        const client = getClient()
        if (!client) return null
        const info = await client.agent.modelOptions({
          computerId: targetComputerId,
          runtimeType: targetRuntimeType,
        })
        if (generation !== modelRequestGeneration.current) return null
        setModelOptions(info)
        setModelOptionsError('')
        return info
      } catch (cause) {
        if (generation !== modelRequestGeneration.current) return null
        setModelOptions(null)
        setModelOptionsError(getRuntimeErrorMessage(cause))
        return null
      } finally {
        if (generation === modelRequestGeneration.current) setLoadingBuiltinModels(false)
      }
    },
    [editRuntimeAvailable],
  )

  const hydrate = useCallback((source: AgentConfig) => {
    setProviderId(source.providerId ?? null)
    setBuiltinModel(source.builtinModel ?? '')
    setModelId(source.modelId)
    setModelApi(source.modelApi)
    setReasoningEffort(source.reasoningEffort)
    setToolsMode(source.toolsMode)
    setContextCompactionPercent(source.contextCompactionPercent)
    setModelValue(
      source.providerId
        ? {
            type: 'provider',
            providerId: source.providerId,
            modelId: source.modelId,
            builtinModel: '',
          }
        : {
            type: 'builtin',
            providerId: null,
            modelId: null,
            builtinModel: source.builtinModel ?? '',
          },
    )
  }, [])

  /** 换目标电脑：作废在途的模型候选请求，并清空模型候选与本次选择。 */
  const resetForTargetChange = useCallback(() => {
    ++createModelRequestGeneration.current
    setModelOptions(null)
    setLoadingBuiltinModels(false)
    setModelApi(null)
    setReasoningEffort(null)
    setToolsMode(null)
    setModelValue((current) =>
      current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current,
    )
  }, [])

  /** 换编程引擎：CodeBuddy / Google Antigravity 主路径是内置模型，其余引擎回到自配模型。 */
  const handleRuntimeTypeChange = useCallback((rt: string) => {
    setModelValue((current) => {
      // CodeBuddy / Antigravity 的主路径是内置模型；未登录时模型字段要直接显示登录入口。
      if (rt === 'codebuddy' || rt === 'antigravity') {
        return { type: 'builtin', providerId: null, modelId: null, builtinModel: '' }
      }
      return current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current
    })
  }, [])

  function handleModelChange(v: ModelSelectValue) {
    const sameProvider = v.providerId === providerId
    setModelValue(v)
    setProviderId(v.providerId)
    setBuiltinModel(v.builtinModel)
    setModelId(v.modelId)
    if (v.type === 'builtin') {
      // Builtin mode has no model API. Keep the selected reasoning effort only if
      // the newly selected model has it as an option; otherwise it means default.
      setModelApi(null)
      const nextItem = modelOptions?.builtinModels.items.find(
        (item) => item.value === v.builtinModel,
      )
      const allowed = nextItem?.reasoningEffortOptions ?? []
      setReasoningEffort((current) =>
        current !== null && !allowed.includes(current) ? null : current,
      )
      return
    }
    if (v.providerId === null) {
      setModelApi(null)
      return
    }
    const provider = providers.find((item) => item.id === v.providerId)
    const available =
      modelOptions?.modelApis.filter((api) => provider?.modelApis.includes(api)) ?? []
    const recommendation = modelOptions?.providerRecommendations?.find(
      (item) => item.providerId === v.providerId,
    )
    // 同 Provider 换模型保留用户已选协议；换 Provider 才按新推荐重选。
    setModelApi(
      sameProvider && modelApi !== null && available.includes(modelApi)
        ? modelApi
        : (promoteRecommended(available, recommendation?.modelApi ?? null)[0] ?? null),
    )
  }

  // 协议候选与有效性：推荐项排第一，且推荐需在有效列表内（运行时不支持时原样返回）。
  const selectedProvider = providers.find((provider) => provider.id === modelValue.providerId)
  const providerRecommendation =
    modelValue.type === 'provider'
      ? (modelOptions?.providerRecommendations?.find(
          (item) => item.providerId === modelValue.providerId,
        ) ?? null)
      : null
  const availableModelApis =
    modelValue.type === 'provider'
      ? promoteRecommended(
          modelOptions?.modelApis.filter((api) => selectedProvider?.modelApis.includes(api)) ?? [],
          providerRecommendation?.modelApi ?? null,
        )
      : []
  const recommendedModelApi =
    modelValue.type === 'provider' &&
    providerRecommendation?.modelApi != null &&
    availableModelApis.includes(providerRecommendation.modelApi)
      ? providerRecommendation.modelApi
      : null
  const protocolStale =
    modelValue.type === 'provider' &&
    modelOptions !== null &&
    modelApi !== null &&
    !availableModelApis.includes(modelApi)
  const protocolInvalid = modelValue.type === 'provider' && (modelApi === null || protocolStale)

  const selectedModel =
    modelValue.type === 'provider'
      ? selectedProvider?.models.find((model) => model.id === modelValue.modelId)
      : undefined
  const declaredWindow = selectedModel?.contextWindow ?? null
  const engineWindow = modelApi
    ? (providerRecommendation?.defaultContextWindows?.[modelApi] ?? null)
    : null
  const windowTokens = declaredWindow ?? engineWindow
  const compactionCap = modelOptions?.contextCompaction
  const compactionSupported = compactionCap?.supported === true
  const compactionVisible =
    compactionSupported && (!compactionCap.requiresContextWindow || windowTokens !== null)
  const compactionBounds =
    compactionSupported && compactionVisible
      ? resolveCompactionBounds(runtimeType, compactionCap, windowTokens)
      : null
  const effectiveCompactionPercent = compactionBounds
    ? Math.min(
        Math.max(contextCompactionPercent ?? compactionBounds.defaultValue, compactionBounds.min),
        compactionBounds.max,
      )
    : null
  const normalizedCompactionPercent = normalizeCompactionPercent(
    contextCompactionPercent,
    compactionBounds,
  )
  const compactionIsDefault = normalizedCompactionPercent === null
  const copyCompactionPercent = copySource?.contextCompactionPercent ?? null
  const compactionAdjustedFromCopy =
    !isEdit &&
    copyCompactionPercent != null &&
    normalizedCompactionPercent !== copyCompactionPercent

  const modelSelectionChanged =
    isEdit && agent
      ? providerId !== agent.providerId ||
        builtinModel !== (agent.builtinModel ?? '') ||
        modelId !== agent.modelId ||
        modelApi !== agent.modelApi ||
        reasoningEffort !== agent.reasoningEffort
      : false
  const builtinSelectionInvalid =
    modelOptions !== null &&
    modelValue.type === 'builtin' &&
    // 只有读取成功（status=ok）才做失效判定；read-failed 时保留已保存值，错误由读取失败提示承担。
    modelOptions.builtinModels.status !== 'read-failed' &&
    !(
      modelOptions.builtinModels.supported &&
      modelOptions.builtinModels.items.some((item) => item.value === modelValue.builtinModel)
    )
  // 「已保存的内置 ID 不在当前列表」与「列表为空/未登录/读取失败」是两种状态：
  // 前者只说明候选清单里没有这个型号，不代表运行时不可用（旧 ID 仍可能跑通），
  // 因此提示改选、不拦截保存（负责人 297602 选 A）。
  const savedBuiltinStale =
    modelOptions !== null &&
    modelOptions.builtinModels.status === 'ok' &&
    modelValue.type === 'builtin' &&
    modelValue.builtinModel !== '' &&
    modelOptions.builtinModels.items.length > 0 &&
    !modelOptions.builtinModels.items.some((item) => item.value === modelValue.builtinModel)
  const selectedBuiltinModelItem =
    modelValue.type === 'builtin'
      ? modelOptions?.builtinModels.items.find((item) => item.value === modelValue.builtinModel)
      : undefined
  const availableBuiltinReasoningEfforts = selectedBuiltinModelItem?.reasoningEffortOptions ?? []
  const builtinEffortInvalid =
    modelOptions !== null &&
    modelOptions.builtinModels.status === 'ok' &&
    modelValue.type === 'builtin' &&
    selectedBuiltinModelItem !== undefined &&
    reasoningEffort !== null &&
    !availableBuiltinReasoningEfforts.includes(reasoningEffort)
  const canSaveEdit =
    !modelSelectionChanged ||
    (modelValue.type === 'builtin' && !builtinSelectionInvalid && !builtinEffortInvalid) ||
    (modelValue.providerId !== null && modelValue.modelId !== null && !protocolInvalid)

  // 只列目标 Computer owner 的模型：非超管且 Computer 不是自己的 → 不列任何自配模型（只留内置）。
  const compatibleProviders = providers.filter((provider: ProviderConfig) => {
    if (!isSuperAdmin && targetOwnerId !== myUserId) return false
    if (
      provider.ownerUserId != null &&
      targetOwnerId != null &&
      provider.ownerUserId !== targetOwnerId
    )
      return false
    // 模型候选没拿到时不过滤：此时“名单为空”不代表“配置失效”，
    // 否则所有供应商都被滤掉，界面会误报“不可用（请重新选择）”。
    if (modelOptions === null) return true
    return provider.modelApis.some((api) => modelOptions.modelApis.includes(api))
  })

  // 引擎信息或模型候选还在路上：模型字段显示“加载中”，不显示“不可用”
  const modelOptionsPending = modelOptions === null && (loadingBuiltinModels || runtimeInfoLoading)

  const refreshModelOptions = () => {
    if (isEdit) {
      if (computerId !== undefined) void fetchEditBuiltinModels(computerId, runtimeType)
      return
    }
    if (computerId !== undefined) void fetchCreateBuiltinModels(computerId, runtimeType, false)
  }

  const loginComputerId = isEdit ? (agent?.computerId ?? null) : (computerId ?? null)
  // 空态按 daemon 的 status 分动作：只有「已安装 + 确认未登录」才是登录场景；
  // 未安装 / 读取失败 / 列表为空走字段行内的引导与重试。
  const builtinLoginStatus =
    modelOptions?.builtinModels.status ??
    (modelOptions?.builtinModels.loggedIn === false ? 'logged-out' : 'empty')
  const loginEligibleRuntime = runtimeType === 'codebuddy' || runtimeType === 'antigravity'
  const builtinNeedsLogin = loginEligibleRuntime && builtinLoginStatus === 'logged-out'

  const verifyRuntimeLogin = async (): Promise<boolean> => {
    if (loginComputerId === null) return false
    const client = getClient()
    if (!client) return false
    const info = await client.computer.runtimeInfo({ id: loginComputerId, view: 'engines' })
    return info.items.find((item) => item.type === runtimeType)?.login?.state === 'logged-in'
  }

  const handleBuiltinLoggedIn = () => {
    setBuiltinLoginOpen(false)
    // 编辑态不能因为登录就静默改掉用户已有的模型：刷新后当前模型仍在列表里就保留；
    // 只有列表拿得到且确实没有当前模型时，才回落到「默认模型」。
    if (isEdit && computerId !== undefined) {
      const current = modelValue.type === 'builtin' ? modelValue.builtinModel : ''
      void (async () => {
        const info = await fetchEditBuiltinModels(computerId, runtimeType)
        if (!info) return
        const items = info.builtinModels.items
        // 编辑态当前模型已定：只在它确实不在列表里时回落「默认模型」，
        // 不自动弹选择器（会打断正在改名称/描述的用户）。
        if (items.length > 0 && !items.some((item) => item.value === current)) {
          handleModelChange({ type: 'builtin', providerId: null, modelId: null, builtinModel: '' })
        }
      })()
      return
    }
    if (computerId !== undefined && runtimeType) {
      void (async () => {
        await fetchCreateBuiltinModels(computerId, runtimeType, true)
        handleModelChange({ type: 'builtin', providerId: null, modelId: null, builtinModel: '' })
        setModelPickerSignal((value) => value + 1)
      })()
      return
    }
    refreshModelOptions()
    handleModelChange({ type: 'builtin', providerId: null, modelId: null, builtinModel: '' })
    setModelPickerSignal((value) => value + 1)
  }

  const allowedReasoningApis = modelOptions?.reasoningEffortModelApis
  const availableReasoningEfforts = (modelOptions?.reasoningEfforts ?? [null]).filter(
    (effort) =>
      effort === null ||
      !allowedReasoningApis ||
      (modelApi !== null && allowedReasoningApis.includes(modelApi)),
  )

  return {
    runtimeType,
    modelValue,
    modelApi,
    reasoningEffort,
    effectiveToolsMode,
    defaultToolsMode,
    contextCompactionPercent,
    setContextCompactionPercent,
    setModelApi,
    setReasoningEffort,
    setToolsMode,
    modelOptions,
    modelOptionsError,
    loadingBuiltinModels,
    modelPickerSignal,
    setModelPickerSignal,
    modelSelectionChanged,
    canSaveEdit,
    builtinSelectionInvalid,
    savedBuiltinStale,
    availableBuiltinReasoningEfforts,
    builtinEffortInvalid,
    compatibleProviders,
    modelOptionsPending,
    refreshModelOptions,
    protocolStale,
    protocolInvalid,
    availableModelApis,
    recommendedModelApi,
    availableReasoningEfforts,
    windowTokens,
    compactionVisible,
    compactionBounds,
    effectiveCompactionPercent,
    compactionIsDefault,
    compactionAdjustedFromCopy,
    copyCompactionPercent,
    normalizedCompactionPercent,
    loginComputerId,
    builtinLoginStatus,
    builtinNeedsLogin,
    loginEligibleRuntime,
    builtinLoginOpen,
    setBuiltinLoginOpen,
    verifyRuntimeLogin,
    handleBuiltinLoggedIn,
    handleModelChange,
    handleRuntimeTypeChange,
    hydrate,
    resetForTargetChange,
    loadCreateModelOptions: fetchCreateBuiltinModels,
    loadEditModelOptions: fetchEditBuiltinModels,
  }
}

export type AgentModelValues = ReturnType<typeof useAgentModelValues>
