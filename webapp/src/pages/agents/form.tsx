/**
 * AgentForm — Agent 创建/编辑共用页面
 *
 * 路由 /agents/create 与 /agents/:id 渲染同一个组件：
 * 无 id = 创建（从 copySource 初始化）；有 id = 编辑（加载 Agent、自检、删除、复制）。
 */
import { Copy, Loader2, Minus, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { CodeBuddyLoginModal } from '@/components/codebuddy-login-modal'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Slider, Textarea } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { formatModelApi } from '@/lib/model-api-labels'
import { isRuntimeSelectable, runtimeAvailabilityText } from '@/lib/runtime-availability'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions, ContextCompactionCapability } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import {
  formatToolsMode,
  formatToolsModeDescription,
  type ToolsMode,
} from '@/lib/tools-mode-labels'
import { getClient } from '@/services/agent-client'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { tasksAffectedByAgent } from '@/services/deletion-impact'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'

function getRuntimeErrorMessage(cause: unknown): string {
  if (isSdkError(cause) && cause.code === 'ComputerOffline') return errorText(cause, '电脑离线')
  if (isSdkError(cause) && cause.code === 'RuntimeUnavailable') {
    return errorText(cause, '编程引擎信息当前不可用')
  }
  return errorText(cause)
}

/** 推荐项排第一；推荐不在有效列表（如运行时不支持）时原样返回。 */
function promoteRecommended(
  list: ModelApi[],
  recommended: ModelApi | null | undefined,
): ModelApi[] {
  if (!recommended || !list.includes(recommended)) return list
  return [recommended, ...list.filter((api) => api !== recommended)]
}

/** 阈值说明：上下文窗口 262K，约 157K 时自动压缩。 */
function formatContextSummary(windowTokens: number, percent: number): string {
  return `上下文窗口 ${formatTokenCount(windowTokens)}，约 ${formatTokenCount(
    Math.floor((windowTokens * percent) / 100),
  )} 时自动压缩`
}

interface CompactionBounds {
  min: number
  max: number
  defaultValue: number
  effectiveWindow: number | null
}

export function resolveCompactionBounds(
  runtimeType: string,
  cap: Extract<ContextCompactionCapability, { supported: true }>,
  windowTokens: number | null,
): CompactionBounds | null {
  let max =
    windowTokens === null
      ? (cap.maxPercentWithoutWindow ?? cap.maxPercent)
      : Math.min(cap.maxPercent, cap.maxEffectivePercent)
  if (
    windowTokens !== null &&
    cap.maxEffectiveReserveTokens !== null &&
    windowTokens > cap.maxEffectiveReserveTokens
  ) {
    max = Math.min(
      max,
      Math.floor(((windowTokens - cap.maxEffectiveReserveTokens) / windowTokens) * 100),
    )
  }
  let min = cap.minPercent
  if (runtimeType === 'claude') {
    min =
      windowTokens === null
        ? 34
        : Math.max(30, Math.ceil(((100_000 - 33_000) / windowTokens) * 100))
  } else if (runtimeType === 'codebuddy') {
    min =
      windowTokens === null ? 35 : Math.max(30, Math.ceil(((100_000 * 0.7) / windowTokens) * 100))
  }
  // 窗口低于 autoCompactWindow 100K 下限时，min 会大于 max：没有可生效区间，隐藏阈值，避免 UI 与实际不一致。
  if (min > max) return null
  const defaultValue = Math.min(Math.max(cap.defaultPercent, min), max)
  let effectiveWindow = windowTokens
  if (windowTokens !== null && runtimeType === 'goose') {
    effectiveWindow = Math.min(windowTokens, cap.effectiveWindowLimitTokens ?? windowTokens)
  } else if (windowTokens !== null && runtimeType === 'claude') {
    effectiveWindow = Math.min(
      Math.max(100_000, Math.floor((windowTokens * defaultValue) / 100) + 33_000),
      1_000_000,
    )
  } else if (windowTokens !== null && runtimeType === 'codebuddy') {
    effectiveWindow = Math.min(
      Math.max(Math.floor((windowTokens * defaultValue) / 70), 100_000),
      1_000_000,
    )
  }
  return { min, max, defaultValue, effectiveWindow }
}

export function normalizeCompactionPercent(
  raw: number | null,
  bounds: CompactionBounds | null,
): number | null {
  if (raw === null || !bounds) return null
  if (raw < 30 || raw > 90) return null
  return Math.min(Math.max(raw, bounds.min), bounds.max)
}

export function formatCompactionSummary(
  runtimeType: string,
  windowTokens: number,
  percent: number,
  effectiveWindow: number,
): string {
  // Goose 的模型标称 1M，但本会话实际窗口 225K；CodeBuddy 超过 1M 会被引擎压到 1M。
  // 其他 runtime 用模型/声明窗口，和用户对模型窗口的直觉一致。
  const displayWindow =
    runtimeType === 'goose' || (runtimeType === 'codebuddy' && windowTokens > 1_000_000)
      ? effectiveWindow
      : windowTokens
  return formatContextSummary(displayWindow, percent)
}

/** 上下文窗口的展示：1M、700K、262K。 */
function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) {
    const value = tokens / 1_000_000
    return `${Number.isInteger(value) ? value : value.toFixed(1)}M`
  }
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}K`
  return String(tokens)
}

export function AgentForm() {
  const { id: idParam } = useParams<{ id: string }>()
  const isEdit = idParam !== undefined
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const runtime = useOptionalAppRuntime()
  const location = useLocation()
  const copySource = (location.state as { copyFrom?: AgentConfig } | null)?.copyFrom

  const agents = useAgentStore((s) => s.agents)
  const addAgent = useAgentStore((s) => s.addAgent)
  const updateAgent = useAgentStore((s) => s.updateAgent)
  const removeAgent = useAgentStore((s) => s.removeAgent)
  const fetchAgents = useAgentStore((s) => s.fetchAgents)
  const providers = useProviderStore((state) => state.providers)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const itemsByComputerId = useRuntimeInfoStore((state) => state.statusItemsByComputerId)
  const loadingByComputerId = useRuntimeInfoStore((state) => state.statusLoadingByComputerId)
  const errorByComputerId = useRuntimeInfoStore((state) => state.statusErrorByComputerId)
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)

  const agent = agents.find((item) => item.id === id)
  const editComputerId = agent?.computerId
  const editRuntimeType = agent?.runtimeType
  const editRuntimeInfos =
    editComputerId !== undefined ? itemsByComputerId[editComputerId] : undefined
  const editRuntimeInfo = editRuntimeInfos?.find((item) => item.type === editRuntimeType)
  const editRuntimeLoading = agent ? loadingByComputerId[agent.computerId] === true : false
  const editStoreError = agent ? errorByComputerId[agent.computerId] : null
  const myUserId = runtime?.user?.id
  const isSuperAdmin = runtime?.user?.isSuperAdmin === true
  // 控制 = owner + 超管；非 owner 对他人 Agent 只读，且不拉取设备内省的 runtimeInfo/modelOptions
  const agentComputer = computers.find((computer) => computer.id === agent?.computerId)
  const canManageAgent =
    !isEdit ||
    isSuperAdmin ||
    (agentComputer?.ownerUserId != null && agentComputer.ownerUserId === myUserId)

  // ── 表单状态：创建态从 copySource 初始化，编辑态由 service 实体重灌 ──
  const [name, setName] = useState(() => agent?.name ?? '')
  const [description, setDescription] = useState(
    () => agent?.description ?? copySource?.description ?? '',
  )
  const [order, setOrder] = useState(() =>
    agent
      ? agent.order != null
        ? String(agent.order)
        : ''
      : copySource?.order === null || copySource?.order === undefined
        ? ''
        : String(copySource.order),
  )
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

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
  const [thresholdOpen, setThresholdOpen] = useState(false)
  const [thresholdDraft, setThresholdDraft] = useState(60)
  const [thresholdTouched, setThresholdTouched] = useState(false)
  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  // 候选顺序即默认：DSH 是 PTC，Pi 是标准模式。未选过的 Agent（null）按该默认展示与比较。
  const defaultToolsMode = modelOptions?.toolsModes?.[0] ?? null
  const effectiveToolsMode = toolsMode ?? defaultToolsMode
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [codeBuddyLoginOpen, setCodeBuddyLoginOpen] = useState(false)
  const [modelPickerSignal, setModelPickerSignal] = useState(0)
  const modelRequestGeneration = useRef(0)

  const [modelApiPickerOpen, setModelApiPickerOpen] = useState(false)
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false)
  const [toolsModePickerOpen, setToolsModePickerOpen] = useState(false)

  // ── 创建态：本地选择 Computer / Runtime ──
  const [createComputerId, setCreateComputerId] = useState<number | null>(
    copySource?.computerId ?? null,
  )
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [createRuntimeType, setCreateRuntimeType] = useState(copySource?.runtimeType ?? '')
  const [showRuntimePicker, setShowRuntimePicker] = useState(false)
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [createRuntimeError, setCreateRuntimeError] = useState('')
  const [modelOptionsError, setModelOptionsError] = useState('')
  const [createRuntimeInfos, setCreateRuntimeInfos] = useState<RuntimeInfo[]>([])
  const runtimeRequestGeneration = useRef(0)
  const createModelRequestGeneration = useRef(0)

  // ── 编辑态：hydration 守卫、删除、自检 ──
  const hydratedAgentId = useRef<number | null>(null)
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | null>(null)

  useEffect(() => {
    if (isEdit) fetchAgents()
    if (computers.length === 0) void fetchComputers()
    if (canManageAgent && agent?.computerId !== undefined) {
      void fetchRuntimeInfos(agent.computerId, { view: 'status' })
    }
  }, [
    agent?.computerId,
    canManageAgent,
    computers.length,
    fetchAgents,
    fetchComputers,
    fetchRuntimeInfos,
    isEdit,
  ])

  const fetchCreateRuntimeInfo = useCallback(
    async (targetComputerId: number, preserveSelection = false): Promise<RuntimeInfo[] | null> => {
      const generation = ++runtimeRequestGeneration.current
      ++createModelRequestGeneration.current
      setCreateRuntimeInfos([])
      setCreateRuntimeError('')
      setModelOptions(null)
      setLoadingBuiltinModels(false)
      if (!preserveSelection) {
        setCreateRuntimeType('')
        setModelApi(null)
        setReasoningEffort(null)
        setToolsMode(null)
        setModelValue((current) =>
          current.type === 'builtin'
            ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
            : current,
        )
      }
      setLoadingRuntimes(true)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接服务器')
        const info = await client.computer.runtimeInfo({ id: targetComputerId, view: 'status' })
        if (generation !== runtimeRequestGeneration.current) return null
        setCreateRuntimeInfos(info.items)
        return info.items
      } catch (cause) {
        if (generation !== runtimeRequestGeneration.current) return null
        setCreateRuntimeError(getRuntimeErrorMessage(cause))
        return null
      } finally {
        if (generation === runtimeRequestGeneration.current) setLoadingRuntimes(false)
      }
    },
    [],
  )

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
      if (editRuntimeInfo?.registered !== true || editRuntimeInfo.availability !== 'available') {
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
    [editRuntimeInfo?.availability, editRuntimeInfo?.registered],
  )

  const copyInitialized = useRef(false)
  useEffect(() => {
    if (isEdit || !copySource || copyInitialized.current) return
    copyInitialized.current = true
    void fetchCreateRuntimeInfo(copySource.computerId, true).then((available) => {
      if (!available) return
      const sourceRuntime = available.find((runtime) => runtime.type === copySource.runtimeType)
      if (!sourceRuntime || !isRuntimeSelectable(sourceRuntime)) {
        setCreateRuntimeError('源智能体的编程引擎当前不可用，请重新选择编程引擎')
        return
      }
      void fetchCreateBuiltinModels(copySource.computerId, copySource.runtimeType, true)
    })
  }, [copySource, fetchCreateBuiltinModels, fetchCreateRuntimeInfo, isEdit])

  useEffect(() => {
    if (!isEdit || !agent || hydratedAgentId.current === agent.id) return
    hydratedAgentId.current = agent.id
    setName(agent.name)
    setDescription(agent.description ?? '')
    setProviderId(agent.providerId ?? null)
    setBuiltinModel(agent.builtinModel ?? '')
    setModelId(agent.modelId)
    setModelApi(agent.modelApi)
    setReasoningEffort(agent.reasoningEffort)
    setToolsMode(agent.toolsMode)
    setContextCompactionPercent(agent.contextCompactionPercent)
    setOrder(agent.order != null ? String(agent.order) : '')
    setModelValue(
      agent.providerId
        ? {
            type: 'provider',
            providerId: agent.providerId,
            modelId: agent.modelId,
            builtinModel: '',
          }
        : {
            type: 'builtin',
            providerId: null,
            modelId: null,
            builtinModel: agent.builtinModel ?? '',
          },
    )
  }, [agent, isEdit])

  useEffect(() => {
    if (!isEdit || editComputerId === undefined || editRuntimeType === undefined) return
    void fetchEditBuiltinModels(editComputerId, editRuntimeType)
  }, [editComputerId, editRuntimeType, fetchEditBuiltinModels, isEdit])

  function handleComputerChange(targetComputerId: number) {
    setCreateComputerId(targetComputerId)
    void fetchCreateRuntimeInfo(targetComputerId)
  }

  function handleRuntimeChange(rt: string) {
    setCreateRuntimeType(rt)
    setModelValue((current) => {
      // CodeBuddy 的主路径是内置模型；未登录时模型字段要直接显示登录入口。
      if (rt === 'codebuddy') {
        return { type: 'builtin', providerId: null, modelId: null, builtinModel: '' }
      }
      return current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current
    })
    if (createComputerId !== null) void fetchCreateBuiltinModels(createComputerId, rt)
  }

  function handleModelChange(v: ModelSelectValue) {
    const sameProvider = v.providerId === providerId
    setModelValue(v)
    setProviderId(v.providerId)
    setBuiltinModel(v.builtinModel)
    setModelId(v.modelId)
    if (v.type === 'builtin') {
      // Builtin mode configures neither model API nor reasoning effort.
      setModelApi(null)
      setReasoningEffort(null)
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

  const formRuntimeType = isEdit ? (agent?.runtimeType ?? '') : createRuntimeType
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
      ? resolveCompactionBounds(formRuntimeType, compactionCap, windowTokens)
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
  const compactionAdjustedFromCopy =
    !isEdit &&
    copySource?.contextCompactionPercent != null &&
    normalizedCompactionPercent !== copySource.contextCompactionPercent

  function openThresholdSheet() {
    if (!compactionBounds) return
    setThresholdDraft(effectiveCompactionPercent ?? compactionBounds.defaultValue)
    setThresholdTouched(false)
    setThresholdOpen(true)
  }

  function confirmThreshold() {
    if (!compactionBounds) return
    if (thresholdTouched) setContextCompactionPercent(thresholdDraft)
    setThresholdOpen(false)
  }

  async function handleSave() {
    if (isEdit) {
      if (!agent) return
      if (
        modelSelectionChanged &&
        modelValue.type === 'provider' &&
        (modelValue.providerId === null || modelValue.modelId === null || protocolInvalid)
      ) {
        setError('请选择可用的自配模型和接口协议')
        return
      }
      setSaving(true)
      setError('')
      try {
        const orderValue = order.trim() ? Number(order) : null
        await updateAgent(agent.id, {
          ...(name.trim() !== agent.name ? { name: name.trim() } : {}),
          ...(description !== agent.description ? { description } : {}),
          ...(order !== (agent.order != null ? String(agent.order) : '')
            ? { order: orderValue }
            : {}),
          ...(modelSelectionChanged
            ? {
                providerId: modelValue.type === 'provider' ? modelValue.providerId : null,
                builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
                modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
                modelApi: modelValue.type === 'provider' ? modelApi : null,
                reasoningEffort: modelValue.type === 'builtin' ? null : reasoningEffort,
              }
            : {}),
          // 工具模式独立于模型选择：null 与 runtime 默认一致，归一化后比较，避免多发字段。
          ...(effectiveToolsMode !== (agent.toolsMode ?? defaultToolsMode)
            ? { toolsMode: effectiveToolsMode }
            : {}),
          ...(normalizedCompactionPercent !== (agent.contextCompactionPercent ?? null)
            ? { contextCompactionPercent: normalizedCompactionPercent }
            : {}),
        })
        // 保存后留在本页；清掉 hydration 守卫，用服务端实体重灌表单以清除 dirty
        hydratedAgentId.current = null
        toast.success('保存成功')
      } catch (e) {
        setError(errorText(e))
      } finally {
        setSaving(false)
      }
      return
    }

    if (!normalizedName || nameDuplicate || createComputerId === null) return
    if (
      modelValue.type === 'provider' &&
      (modelValue.providerId === null || modelValue.modelId === null || protocolInvalid)
    )
      return
    setSaving(true)
    try {
      const created = await addAgent({
        name: normalizedName,
        computerId: createComputerId,
        description: description || undefined,
        providerId:
          modelValue.type === 'provider' ? (modelValue.providerId ?? undefined) : undefined,
        builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
        modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
        modelApi: modelValue.type === 'provider' ? modelApi : null,
        reasoningEffort: modelValue.type === 'builtin' ? null : reasoningEffort,
        toolsMode: effectiveToolsMode,
        contextCompactionPercent: normalizedCompactionPercent,
        runtimeType: createRuntimeType,
        order: order.trim() ? Number(order) : null,
      })
      toast.success('智能体已创建')
      navigate(`/agents/${created.id}`, { replace: true })
    } catch {
      throw new Error('创建失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!agent) return
    setDeleting(true)
    setError('')
    try {
      await removeAgent(agent.id)
      toast.success('智能体已删除')
      const remaining = agents.filter((item) => item.id !== agent.id)
      if (remaining.length === 0) {
        // 最后一个智能体：有模型配置回任务页用“添加智能体”，没有配置才进首跑。
        navigate(providers.length > 0 ? '/home/tasks' : '/home', { replace: true })
        return
      }
      navigate('/agents', { replace: true })
    } catch (e) {
      setError(errorText(e))
    } finally {
      setDeleting(false)
    }
  }

  async function openDeleteSheet() {
    if (!agent) return
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await refreshTaskLists({ throwOnError: true })
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  async function handleTest() {
    if (!agent) return
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('未连接服务器')
        return
      }
      const result = await client.agent.selfTest({ id: agent.id })
      setTestResult(result)
      setTestDrawerOpen(true)
    } catch (e) {
      setError(errorText(e))
    } finally {
      setTesting(false)
    }
  }

  const normalizedName = name.trim()
  const nameDuplicate = agents.some(
    (item) => item.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  const modelSelectionChanged =
    isEdit && agent
      ? providerId !== agent.providerId ||
        builtinModel !== (agent.builtinModel ?? '') ||
        modelId !== agent.modelId ||
        modelApi !== agent.modelApi ||
        reasoningEffort !== agent.reasoningEffort
      : false
  const hasChanges =
    isEdit && agent
      ? name.trim() !== agent.name ||
        description !== agent.description ||
        providerId !== agent.providerId ||
        builtinModel !== (agent.builtinModel ?? '') ||
        modelId !== agent.modelId ||
        modelApi !== agent.modelApi ||
        reasoningEffort !== agent.reasoningEffort ||
        contextCompactionPercent !== agent.contextCompactionPercent ||
        effectiveToolsMode !== (agent.toolsMode ?? defaultToolsMode) ||
        order !== (agent.order != null ? String(agent.order) : '')
      : false
  const builtinSelectionInvalid =
    modelOptions !== null &&
    modelValue.type === 'builtin' &&
    !(
      modelOptions.builtinModels.supported &&
      modelOptions.builtinModels.items.some((item) => item.value === modelValue.builtinModel)
    )
  // 「已保存的内置 ID 不在当前列表」与「列表为空/未登录/读取失败」是两种状态：
  // 前者只说明候选清单里没有这个型号，不代表运行时不可用（旧 ID 仍可能跑通），
  // 因此提示改选、不拦截保存（负责人 297602 选 A）。
  const savedBuiltinStale =
    modelOptions !== null &&
    modelValue.type === 'builtin' &&
    modelValue.builtinModel !== '' &&
    modelOptions.builtinModels.items.length > 0 &&
    !modelOptions.builtinModels.items.some((item) => item.value === modelValue.builtinModel)
  const canSaveEdit =
    !modelSelectionChanged ||
    (modelValue.type === 'builtin' && !builtinSelectionInvalid) ||
    (modelValue.providerId !== null && modelValue.modelId !== null && !protocolInvalid)

  const canCreate =
    createComputerId !== null &&
    normalizedName.length > 0 &&
    !nameDuplicate &&
    !!createRuntimeType &&
    createRuntimeInfos.some(
      (runtime) => runtime.type === createRuntimeType && isRuntimeSelectable(runtime),
    ) &&
    (modelValue.type === 'provider'
      ? modelValue.providerId !== null && modelValue.modelId !== null && !protocolInvalid
      : !builtinSelectionInvalid) &&
    !saving

  // 只列目标 Computer owner 的模型：非超管且 Computer 不是自己的 → 不列任何自配模型（只留内置）。
  const targetComputerId = isEdit ? editComputerId : createComputerId
  const targetOwnerId =
    computers.find((computer) => computer.id === targetComputerId)?.ownerUserId ?? myUserId
  const compatibleProviders = providers.filter((provider) => {
    if (!isSuperAdmin && targetOwnerId !== myUserId) return false
    if (
      provider.ownerUserId != null &&
      targetOwnerId != null &&
      provider.ownerUserId !== targetOwnerId
    )
      return false
    // 模型候选没拿到时不过滤：此时"名单为空"不代表"配置失效"，
    // 否则所有供应商都被滤掉，界面会误报"不可用（请重新选择）"。
    if (modelOptions === null) return true
    return provider.modelApis.some((api) => modelOptions.modelApis.includes(api))
  })

  // 引擎信息或模型候选还在路上：模型字段显示"加载中"，不显示"不可用"
  const modelOptionsPending =
    modelOptions === null &&
    (loadingBuiltinModels || (isEdit ? editRuntimeLoading : loadingRuntimes))

  const createRuntimeItems: PickerItem[] = createRuntimeInfos.map((runtime) => {
    const selectable = isRuntimeSelectable(runtime)
    return {
      id: runtime.type,
      label: getRuntimeLabel(runtime.type),
      subtitle: selectable ? runtimeAvailabilityText(runtime) : undefined,
      disabled: !selectable,
      disabledDescription: selectable ? undefined : runtimeAvailabilityText(runtime),
    }
  })

  const refreshModelOptions = () => {
    if (isEdit) {
      if (editComputerId !== undefined && editRuntimeType !== undefined) {
        void fetchEditBuiltinModels(editComputerId, editRuntimeType)
      }
      return
    }
    if (createComputerId !== null)
      void fetchCreateBuiltinModels(createComputerId, createRuntimeType, false)
  }

  const codeBuddyComputerId = isEdit ? (agent?.computerId ?? null) : createComputerId
  // 空态按 daemon 的 status 分动作：只有「已安装 + 确认未登录」才是登录场景；
  // 未安装 / 读取失败 / 列表为空走字段行内的引导与重试。
  const codeBuddyLoginStatus =
    modelOptions?.builtinModels.status ??
    (modelOptions?.builtinModels.loggedIn === false ? 'logged-out' : 'empty')
  const codeBuddyNeedsLogin =
    formRuntimeType === 'codebuddy' && codeBuddyLoginStatus === 'logged-out'

  const verifyCodeBuddyLogin = async (): Promise<boolean> => {
    if (codeBuddyComputerId === null) return false
    const client = getClient()
    if (!client) return false
    const info = await client.computer.runtimeInfo({ id: codeBuddyComputerId, view: 'engines' })
    return info.items.find((item) => item.type === 'codebuddy')?.login?.state === 'logged-in'
  }

  const handleCodeBuddyLoggedIn = () => {
    setCodeBuddyLoginOpen(false)
    // 编辑态不能因为登录就静默改掉用户已有的模型：刷新后当前模型仍在列表里就保留；
    // 只有列表拿得到且确实没有当前模型时，才回落到「默认模型」。
    if (isEdit && editComputerId !== undefined && editRuntimeType !== undefined) {
      const current = modelValue.type === 'builtin' ? modelValue.builtinModel : ''
      void (async () => {
        const info = await fetchEditBuiltinModels(editComputerId, editRuntimeType)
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
    if (createComputerId !== null && createRuntimeType) {
      void (async () => {
        await fetchCreateBuiltinModels(createComputerId, createRuntimeType, true)
        handleModelChange({ type: 'builtin', providerId: null, modelId: null, builtinModel: '' })
        setModelPickerSignal((value) => value + 1)
      })()
      return
    }
    refreshModelOptions()
    handleModelChange({ type: 'builtin', providerId: null, modelId: null, builtinModel: '' })
    setModelPickerSignal((value) => value + 1)
  }

  const nameOrderRow = (
    <div className="flex gap-3 px-4 py-3">
      <label htmlFor="agent-name" className="min-w-0 flex-1">
        <span className="mb-2 block text-xs text-muted-foreground">
          名称<span className="ml-0.5 text-destructive">*</span>
        </span>
        <Input
          id="agent-name"
          type={isEdit ? undefined : 'text'}
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder={isEdit ? undefined : '例如：代码助手'}
          autoComplete={isEdit ? undefined : 'off'}
          autoFocus={!isEdit && Boolean(copySource)}
          error={!isEdit && nameDuplicate ? '该名称已存在' : undefined}
        />
        {isEdit && <p className="mt-1 text-xs text-muted-foreground">智能体 ID：{agent?.id}</p>}
      </label>
      <div className="w-32 shrink-0">
        <label htmlFor="agent-order" className="mb-2 block text-xs text-muted-foreground">
          排序
        </label>
        <span className="flex h-11 overflow-hidden rounded-[var(--radius)] border border-input bg-background focus-within:ring-2 focus-within:ring-ring">
          <button
            type="button"
            aria-label="排序减一"
            className="flex w-10 shrink-0 items-center justify-center border-r border-input text-muted-foreground active:bg-muted"
            onClick={() => setOrder(String((Number(order) || 0) - 1))}
            disabled={isEdit && (saving || deleting)}
          >
            <Minus size={16} />
          </button>
          <input
            id="agent-order"
            type="number"
            step="1"
            value={order}
            onChange={(event) => setOrder(event.target.value)}
            aria-label="排序"
            disabled={isEdit && (saving || deleting)}
            className="min-w-0 flex-1 bg-transparent px-1 text-center text-base outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
          />
          <button
            type="button"
            aria-label="排序加一"
            className="flex w-10 shrink-0 items-center justify-center border-l border-input text-muted-foreground active:bg-muted"
            onClick={() => setOrder(String((Number(order) || 0) + 1))}
            disabled={isEdit && (saving || deleting)}
          >
            <Plus size={16} />
          </button>
        </span>
      </div>
    </div>
  )

  const descriptionField = (
    <FormField label="描述">
      <Textarea
        value={description}
        onChange={(e) => setDescription(e.target.value)}
        placeholder="可选，智能体的描述信息"
        className="min-h-[120px]"
        autoHeight
      />
    </FormField>
  )

  const modelFields = (
    <>
      <FormField label="模型" required={!isEdit}>
        <ModelSelectField
          value={modelValue}
          onChange={handleModelChange}
          providers={compatibleProviders}
          builtinModels={modelOptions?.builtinModels ?? null}
          loading={modelOptionsPending}
          // 登录入口只在 status=logged-out（已安装 + 确认未登录）时出现；
          // 未安装 / 读取失败 / 列表为空都不放登录按钮。
          builtinEmptyAction={
            codeBuddyLoginStatus === 'logged-out'
              ? { label: '登录 CodeBuddy', onClick: () => setCodeBuddyLoginOpen(true) }
              : undefined
          }
          onRetry={refreshModelOptions}
          openSignal={modelPickerSignal}
        />
      </FormField>
      {modelOptionsError && (
        <div className="mt-2 flex items-center justify-between gap-3 px-4">
          <p className="min-w-0 flex-1 text-xs leading-5 text-destructive">{modelOptionsError}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="shrink-0"
            onClick={refreshModelOptions}
          >
            重试
          </Button>
        </div>
      )}
      {!modelOptionsError &&
        !codeBuddyNeedsLogin &&
        builtinSelectionInvalid &&
        (savedBuiltinStale ? (
          <div className="mt-2 flex items-center justify-between gap-3 px-4">
            <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
              当前保存的内置模型（{modelValue.builtinModel}）已不在可用列表中，请重新选择
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={() => setModelPickerSignal((value) => value + 1)}
            >
              重新选择
            </Button>
          </div>
        ) : formRuntimeType === 'codebuddy' && modelOptions?.builtinModels.emptyMessage ? (
          <div className="mt-2 flex items-center justify-between gap-3 px-4">
            <p className="min-w-0 flex-1 text-xs leading-5 text-muted-foreground">
              {modelOptions.builtinModels.emptyMessage}
            </p>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              onClick={refreshModelOptions}
            >
              重试
            </Button>
          </div>
        ) : (
          <p className="px-4 text-xs text-muted-foreground">
            这个引擎没有可用的内置模型，请选择自配模型
          </p>
        ))}
      {modelValue.type === 'provider' && (
        <div className="flex gap-3 px-4 py-3">
          <div className="min-w-0 flex-1">
            <span className="mb-2 block text-xs text-muted-foreground">接口协议</span>
            {protocolStale ? (
              <div className="rounded-[var(--radius)] border border-input px-3 py-2 text-sm">
                <div className="truncate">{modelApi ? formatModelApi(modelApi) : ''}</div>
                <div className="mt-1 text-xs text-amber-600">当前协议已不适用，请重新选择</div>
              </div>
            ) : availableModelApis.length <= 1 ? (
              <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                {modelOptionsPending
                  ? '加载中…'
                  : availableModelApis[0]
                    ? formatModelApi(availableModelApis[0])
                    : '无兼容接口协议'}
              </div>
            ) : (
              <button
                type="button"
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
                onClick={() => setModelApiPickerOpen(true)}
              >
                <span className="truncate">
                  {modelApi ? formatModelApi(modelApi) : '选择接口协议'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            )}
          </div>
          <div className="min-w-0 flex-1">
            <span className="mb-2 block text-xs text-muted-foreground">推理强度</span>
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm disabled:opacity-50"
              disabled={!modelOptions}
              onClick={() => setReasoningPickerOpen(true)}
            >
              <span className="truncate">{reasoningEffort ?? '默认'}</span>
              <span aria-hidden="true">›</span>
            </button>
          </div>
        </div>
      )}
      {(modelOptions?.toolsModes?.length ?? 0) > 0 && (
        <div className="px-4 pb-3">
          <span className="mb-2 block text-xs text-muted-foreground">模式</span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
            onClick={() => setToolsModePickerOpen(true)}
          >
            <span className="truncate">
              {effectiveToolsMode ? formatToolsMode(effectiveToolsMode) : null}
            </span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      )}
      {compactionVisible && compactionBounds && effectiveCompactionPercent !== null && (
        <div className="px-4 pb-3">
          <span className="mb-2 block text-xs text-muted-foreground">上下文压缩阈值</span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
            onClick={openThresholdSheet}
          >
            <span className="truncate tabular-nums">
              {effectiveCompactionPercent}%
              {compactionIsDefault && (
                <span className="ml-2 text-xs font-normal text-muted-foreground">默认</span>
              )}
            </span>
            <span aria-hidden="true">›</span>
          </button>
          {windowTokens !== null && (
            <p className="mt-2 text-xs leading-5 text-muted-foreground">
              {formatCompactionSummary(
                formRuntimeType,
                windowTokens,
                effectiveCompactionPercent,
                compactionBounds.effectiveWindow ?? windowTokens,
              )}
            </p>
          )}
          {compactionAdjustedFromCopy && (
            <p className="mt-2 text-xs leading-5 text-amber-600">
              源 Agent 的 {copySource?.contextCompactionPercent}%
              超出可调范围，已按当前上限/默认创建。
            </p>
          )}
        </div>
      )}
    </>
  )

  const allowedReasoningApis = modelOptions?.reasoningEffortModelApis
  const availableReasoningEfforts = (modelOptions?.reasoningEfforts ?? [null]).filter(
    (effort) =>
      effort === null ||
      !allowedReasoningApis ||
      (modelApi !== null && allowedReasoningApis.includes(modelApi)),
  )

  const modelPickers = (
    <>
      <PickerModal
        visible={modelApiPickerOpen}
        title="选择接口协议"
        items={availableModelApis.map((api) => ({
          id: api,
          label: formatModelApi(api),
          ...(api === recommendedModelApi ? { badge: '推荐' } : {}),
        }))}
        selectedId={modelApi}
        onSelect={(item) => {
          if (typeof item.id === 'string') setModelApi(item.id as ModelApi)
        }}
        onClose={() => setModelApiPickerOpen(false)}
      />
      <PickerModal
        visible={reasoningPickerOpen}
        title="选择推理强度"
        items={availableReasoningEfforts.map((effort) => ({
          id: effort ?? 'default',
          label: effort ?? '默认',
        }))}
        selectedId={reasoningEffort ?? 'default'}
        onSelect={(item) => setReasoningEffort(item.id === 'default' ? null : String(item.id))}
        onClose={() => setReasoningPickerOpen(false)}
      />
      <PickerModal
        visible={toolsModePickerOpen}
        title="选择模式"
        items={(modelOptions?.toolsModes ?? []).map((mode) => ({
          id: mode,
          label: formatToolsMode(mode),
          subtitle: formatToolsModeDescription(mode),
        }))}
        selectedId={effectiveToolsMode}
        onSelect={(item) => setToolsMode(item.id as ToolsMode)}
        onClose={() => setToolsModePickerOpen(false)}
      />
      <Modal
        open={thresholdOpen}
        onOpenChange={setThresholdOpen}
        variant="content"
        // 滑块草稿还没点确认，点遮罩关闭会丢掉。
        maskClosable={false}
        title="上下文压缩阈值"
        description="上下文达到设定比例后自动压缩。"
        bodyClassName="px-0 py-0"
        footer={
          <Button size="lg" onClick={confirmThreshold}>
            确认
          </Button>
        }
      >
        <div className="px-6 pt-4 pb-6">
          <div className="py-2 text-center text-5xl font-semibold tabular-nums">
            {thresholdDraft}%
          </div>
          {contextCompactionPercent === null && !thresholdTouched && (
            <div className="pb-1 text-center text-xs text-muted-foreground">默认</div>
          )}
          {(thresholdDraft < 30 || thresholdDraft > 90) && (
            <p className="pb-1 text-center text-xs text-amber-600">
              当前 {thresholdDraft}% 超出可调范围（30–90%）
            </p>
          )}
          <Slider
            min={compactionBounds?.min ?? 30}
            max={compactionBounds?.max ?? 90}
            step={5}
            value={Math.min(
              compactionBounds?.max ?? 90,
              Math.max(compactionBounds?.min ?? 30, thresholdDraft),
            )}
            onValueChange={(value) => {
              setThresholdTouched(true)
              setThresholdDraft(value)
            }}
            aria-label="上下文压缩阈值"
            aria-valuetext={
              windowTokens === null
                ? `${thresholdDraft}%`
                : `${thresholdDraft}%，约 ${formatTokenCount(Math.floor((windowTokens * thresholdDraft) / 100))}`
            }
          />
          <div className="flex justify-between text-xs text-muted-foreground">
            <span>{compactionBounds?.min ?? 30}%</span>
            <span>{compactionBounds?.max ?? 90}%</span>
          </div>
          {windowTokens !== null && compactionBounds && (
            <p className="mt-4 border-t border-border pt-4 text-sm text-muted-foreground">
              {formatCompactionSummary(
                formRuntimeType,
                windowTokens,
                thresholdDraft,
                compactionBounds.effectiveWindow ?? windowTokens,
              )}
            </p>
          )}
        </div>
      </Modal>
    </>
  )

  if (isEdit) {
    if (!agent) {
      return (
        <PageLayout>
          <PageHeader title="智能体" backButton="/agents" />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">智能体不存在</p>
            <Button variant="ghost" size="sm" onClick={() => navigate('/agents')}>
              返回列表
            </Button>
          </div>
        </PageLayout>
      )
    }

    const runtimeInfo = editRuntimeInfo
    const runtimeLoading = editRuntimeLoading
    const runtimeError = editStoreError
    const isBuiltinRuntime =
      runtimeInfo?.registered === true &&
      runtimeInfo.availability === 'available' &&
      runtimeInfo.supportsBuiltinModels === true
    const runtimeMetadataReady = editRuntimeInfos !== undefined && !runtimeLoading && !runtimeError
    const canTest =
      runtimeMetadataReady &&
      runtimeInfo?.registered === true &&
      runtimeInfo.availability === 'available' &&
      (!!agent.providerId || (!agent.providerId && isBuiltinRuntime))

    return (
      <PageLayout>
        <PageHeader
          title={agent.name}
          backButton="/agents"
          rightAction={
            <Button
              variant="outline"
              size="sm"
              aria-label="复制智能体"
              onClick={() => navigate('/agents/create', { state: { copyFrom: agent } })}
            >
              <Copy size={16} className="mr-1" />
              复制
            </Button>
          }
        />
        <div className="flex-1 overflow-auto">
          <fieldset disabled={!canManageAgent} className="mt-2 min-w-0 divide-y divide-border">
            {nameOrderRow}

            <div className="flex gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <span className="mb-2 block text-xs text-muted-foreground">电脑</span>
                <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                  <span className="min-w-0 truncate">
                    {getComputerLabel(agent.computerId, computers)}
                  </span>
                </div>
              </div>
              <div className="min-w-0 flex-1">
                <span className="mb-2 block text-xs text-muted-foreground">编程引擎</span>
                <div className="flex h-11 items-center truncate rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                  {getRuntimeLabel(agent.runtimeType)}
                </div>
                {runtimeLoading && (
                  <p className="mt-1 text-xs text-muted-foreground">编程引擎信息加载中</p>
                )}
                {runtimeInfo?.availability === 'unavailable' && (
                  <p className="mt-1 text-xs text-destructive">
                    {runtimeInfo.unavailableReason ?? '编程引擎不可用'}
                  </p>
                )}
                {runtimeMetadataReady && runtimeInfo === undefined && (
                  <p className="mt-1 text-xs text-destructive">此引擎在当前电脑上不可用</p>
                )}
                {runtimeError && (
                  <div className="mt-1 flex items-center justify-between gap-2 text-xs text-destructive">
                    <span>{runtimeError}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() =>
                        void fetchRuntimeInfos(agent.computerId, { force: true, view: 'status' })
                      }
                    >
                      重试
                    </Button>
                  </div>
                )}
              </div>
            </div>

            {descriptionField}

            {modelFields}
          </fieldset>
        </div>

        {modelPickers}

        <AgentDetailActions
          error={error}
          saving={saving}
          deleting={deleting}
          testing={testing}
          hasChanges={hasChanges && canSaveEdit}
          canTest={canTest}
          canManage={canManageAgent}
          onSave={handleSave}
          onTest={handleTest}
          onDelete={() => void openDeleteSheet()}
        />

        <Modal
          open={deleteSheetOpen}
          onOpenChange={setDeleteSheetOpen}
          variant="confirm"
          busy={deleting}
          title={`删除「${agent.name}」`}
          description="删除后无法恢复；历史任务、事件和对话仍会保留。"
          bodyClassName="px-0 pb-0"
          footer={
            <>
              <Button
                variant="destructive"
                size="lg"
                onClick={handleDelete}
                disabled={deleting || impactLoading || Boolean(impactError)}
              >
                {deleting ? '删除中…' : '删除'}
              </Button>
              <Button variant="outline" size="lg" onClick={() => setDeleteSheetOpen(false)}>
                取消
              </Button>
            </>
          }
        >
          <DeletionImpactList
            loading={impactLoading}
            error={impactError}
            sections={[
              {
                title: '受影响的开放任务',
                items: tasksAffectedByAgent(agent.id, Object.values(taskById)),
              },
            ]}
          />
        </Modal>

        <AgentTestResultDrawer
          open={testDrawerOpen}
          onOpenChange={setTestDrawerOpen}
          result={testResult}
        />

        {codeBuddyComputerId !== null && (
          <CodeBuddyLoginModal
            open={codeBuddyLoginOpen}
            onOpenChange={setCodeBuddyLoginOpen}
            computerId={codeBuddyComputerId}
            onVerify={verifyCodeBuddyLogin}
            onSucceeded={handleCodeBuddyLoggedIn}
          />
        )}
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader title="创建智能体" backButton />

      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          {nameOrderRow}

          <div className="flex gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                电脑<span className="ml-0.5 text-destructive">*</span>
              </span>
              <button
                type="button"
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm"
                onClick={() => setShowComputerPicker(true)}
              >
                <span className="truncate">
                  {availableComputers.find((computer) => computer.id === createComputerId)?.name ||
                    '选择电脑'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                编程引擎<span className="ml-0.5 text-destructive">*</span>
              </span>
              <button
                type="button"
                disabled={!createComputerId || loadingRuntimes}
                onClick={() => setShowRuntimePicker(true)}
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm disabled:opacity-50"
              >
                <span className="truncate">
                  {loadingRuntimes
                    ? '加载中...'
                    : createRuntimeType
                      ? getRuntimeLabel(createRuntimeType)
                      : '选择编程引擎'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>
          {createRuntimeError && (
            <p className="px-4 pb-3 text-xs text-destructive">{createRuntimeError}</p>
          )}

          {descriptionField}

          {modelFields}
        </div>
      </div>

      <PageFooter>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleSave}
          disabled={!canCreate}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
        </Button>
      </PageFooter>

      {modelPickers}

      <PickerModal
        visible={showComputerPicker}
        title="选择电脑"
        items={availableComputers.map((computer) => ({
          id: computer.id,
          label: computer.name,
          subtitle: undefined,
        }))}
        selectedId={createComputerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') handleComputerChange(item.id)
        }}
        onClose={() => setShowComputerPicker(false)}
      />

      <PickerModal
        visible={showRuntimePicker}
        title="选择编程引擎"
        items={createRuntimeItems}
        selectedId={createRuntimeType}
        onSelect={(item) => {
          if (typeof item.id === 'string') handleRuntimeChange(item.id)
        }}
        onClose={() => setShowRuntimePicker(false)}
      />

      {codeBuddyComputerId !== null && (
        <CodeBuddyLoginModal
          open={codeBuddyLoginOpen}
          onOpenChange={setCodeBuddyLoginOpen}
          computerId={codeBuddyComputerId}
          onVerify={verifyCodeBuddyLogin}
          onSucceeded={handleCodeBuddyLoggedIn}
        />
      )}
    </PageLayout>
  )
}
