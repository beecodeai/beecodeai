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
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormField,
  Input,
  Slider,
  Textarea,
} from '@/components/ui'
import { formatModelApi } from '@/lib/model-api-labels'
import { isRuntimeSelectable, runtimeAvailabilityText } from '@/lib/runtime-availability'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { errorText, isSdkError } from '@/lib/sdk'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { formatToolsMode, type ToolsMode } from '@/lib/tools-mode-labels'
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

/** 上下文窗口/压缩点的展示：1M、700K、262K。 */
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
  const itemsByComputerId = useRuntimeInfoStore((state) => state.itemsByComputerId)
  const loadingByComputerId = useRuntimeInfoStore((state) => state.loadingByComputerId)
  const errorByComputerId = useRuntimeInfoStore((state) => state.errorByComputerId)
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
  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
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
    if (canManageAgent && agent?.computerId !== undefined) void fetchRuntimeInfos(agent.computerId)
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
        const info = await client.computer.runtimeInfo({ id: targetComputerId })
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
      setCreateRuntimeError('')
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
        if (!preserveSelection) {
          setReasoningEffort(info.reasoningEfforts[0] ?? null)
          setToolsMode(info.toolsModes?.[0] ?? null)
        }
      } catch (cause) {
        if (generation !== createModelRequestGeneration.current) return
        setCreateRuntimeError(getRuntimeErrorMessage(cause))
      } finally {
        if (generation === createModelRequestGeneration.current) setLoadingBuiltinModels(false)
      }
    },
    [],
  )

  const fetchEditBuiltinModels = useCallback(
    async (targetComputerId: number, targetRuntimeType: string) => {
      const generation = ++modelRequestGeneration.current
      if (editRuntimeInfo?.registered !== true || editRuntimeInfo.availability !== 'available') {
        setModelOptions(null)
        setLoadingBuiltinModels(false)
        return
      }
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) return
        const info = await client.agent.modelOptions({
          computerId: targetComputerId,
          runtimeType: targetRuntimeType,
        })
        if (generation !== modelRequestGeneration.current) return
        setModelOptions(info)
      } catch {
        if (generation !== modelRequestGeneration.current) return
        setModelOptions(null)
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
    setModelValue((current) =>
      current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current,
    )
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
  const isDshRuntime = formRuntimeType === 'deepseekharness'
  const selectedModel =
    modelValue.type === 'provider'
      ? selectedProvider?.models.find((model) => model.id === modelValue.modelId)
      : undefined
  const declaredWindow = selectedModel?.contextWindow ?? null
  const engineWindow = modelApi
    ? (providerRecommendation?.defaultContextWindows?.[modelApi] ?? null)
    : null
  const windowTokens = declaredWindow ?? engineWindow
  const windowSource =
    declaredWindow !== null ? '模型声明' : engineWindow !== null ? '引擎默认' : null
  const effectiveCompactionPercent = contextCompactionPercent ?? 60
  const compactionTokens =
    windowTokens === null ? null : Math.floor((windowTokens * effectiveCompactionPercent) / 100)

  function openThresholdSheet() {
    setThresholdDraft(contextCompactionPercent ?? 60)
    setThresholdOpen(true)
  }

  function confirmThreshold() {
    setContextCompactionPercent(thresholdDraft)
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
          // 工具模式独立于模型选择：null 与 ptc 行为一致，归一化后比较，避免多发字段。
          ...((toolsMode ?? 'ptc') !== (agent.toolsMode ?? 'ptc') ? { toolsMode } : {}),
          ...(contextCompactionPercent !== agent.contextCompactionPercent
            ? { contextCompactionPercent }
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
        toolsMode,
        contextCompactionPercent: isDshRuntime ? contextCompactionPercent : null,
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
        (toolsMode ?? 'ptc') !== (agent.toolsMode ?? 'ptc') ||
        order !== (agent.order != null ? String(agent.order) : '')
      : false
  const canSaveEdit =
    !modelSelectionChanged ||
    modelValue.type === 'builtin' ||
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
      : true) &&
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
    return provider.modelApis.some((api) => modelOptions?.modelApis.includes(api))
  })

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
          runtimeType={isEdit ? (agent?.runtimeType ?? '') : createRuntimeType}
          computerId={isEdit ? (agent?.computerId ?? null) : createComputerId}
          onBuiltinModelsRefresh={refreshModelOptions}
          loading={loadingBuiltinModels}
        />
      </FormField>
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
                {availableModelApis[0] ? formatModelApi(availableModelApis[0]) : '无兼容接口协议'}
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
            <span className="truncate">{formatToolsMode(toolsMode)}</span>
            <span aria-hidden="true">›</span>
          </button>
        </div>
      )}
      {isDshRuntime && (
        <div className="px-4 pb-3">
          <span className="mb-2 block text-xs text-muted-foreground">上下文压缩阈值</span>
          <button
            type="button"
            className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
            onClick={openThresholdSheet}
          >
            <span className="truncate tabular-nums">{effectiveCompactionPercent}%</span>
            <span aria-hidden="true">›</span>
          </button>
          <p className="mt-2 text-xs leading-5 text-muted-foreground">
            {windowTokens === null
              ? '窗口未声明 · 按引擎默认计算'
              : `窗口 ${formatTokenCount(windowTokens)}（${windowSource}） · 约 ${formatTokenCount(compactionTokens ?? 0)} 时自动压缩`}
          </p>
        </div>
      )}
    </>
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
        items={(modelOptions?.reasoningEfforts ?? [null]).map((effort) => ({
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
          subtitle: mode === 'ptc' ? '能力和标准模式相同，更高效更省Token' : '功能完整的编码智能体',
        }))}
        selectedId={toolsMode ?? 'ptc'}
        onSelect={(item) => setToolsMode(item.id as ToolsMode)}
        onClose={() => setToolsModePickerOpen(false)}
      />
      <Drawer open={thresholdOpen} onOpenChange={setThresholdOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>上下文压缩阈值</DrawerTitle>
            <DrawerDescription className="mt-1">
              达到阈值时自动压缩上下文；滑块只改草稿，点确认才写回表单。
            </DrawerDescription>
          </DrawerHeader>
          <div className="px-4 pb-2">
            <div className="py-2 text-center text-5xl font-semibold tabular-nums">
              {thresholdDraft}%
            </div>
            {(thresholdDraft < 30 || thresholdDraft > 90) && (
              <p className="pb-1 text-center text-xs text-amber-600">
                超出界面范围（30–90）；不拖动则保留原值
              </p>
            )}
            <Slider
              min={30}
              max={90}
              step={5}
              value={Math.min(90, Math.max(30, thresholdDraft))}
              onChange={(event) => setThresholdDraft(Number(event.target.value))}
              aria-label="上下文压缩阈值"
              aria-valuetext={
                windowTokens === null
                  ? `${thresholdDraft}%`
                  : `${thresholdDraft}%，约 ${formatTokenCount(Math.floor((windowTokens * thresholdDraft) / 100))}`
              }
            />
            <div className="flex justify-between text-xs text-muted-foreground">
              <span>30%</span>
              <span>90%</span>
            </div>
            <dl className="mt-4 space-y-3 border-t border-border pt-4 text-sm">
              <div className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">上下文窗口</dt>
                <dd className="text-right tabular-nums">
                  {windowTokens === null
                    ? '未声明（按引擎默认）'
                    : `${formatTokenCount(windowTokens)} · ${windowSource}`}
                </dd>
              </div>
              <div className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">压缩点</dt>
                <dd className="text-right tabular-nums">
                  {windowTokens === null
                    ? '—'
                    : `约 ${formatTokenCount(Math.floor((windowTokens * thresholdDraft) / 100))}（${thresholdDraft}%）`}
                </dd>
              </div>
            </dl>
            <p className="mt-4 text-xs leading-5 text-muted-foreground">
              压缩点按窗口比例估算，实际触发受引擎输出预留/余量影响；窗口来自模型声明或引擎默认，两者都没有时才显示未声明。
            </p>
          </div>
          <DrawerFooter>
            <Button size="lg" onClick={confirmThreshold}>
              确认
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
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
                {runtimeInfo?.registered === false &&
                  runtimeInfo.availability !== 'unavailable' && (
                    <p className="mt-1 text-xs text-destructive">编程引擎未注册</p>
                  )}
                {runtimeInfo?.availability === 'unavailable' && (
                  <p className="mt-1 text-xs text-destructive">
                    {runtimeInfo.unavailableReason ?? '编程引擎不可用'}
                  </p>
                )}
                {runtimeError && (
                  <div className="mt-1 flex items-center justify-between gap-2 text-xs text-destructive">
                    <span>{runtimeError}</span>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => void fetchRuntimeInfos(agent.computerId, { force: true })}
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

        <Drawer open={deleteSheetOpen} onOpenChange={setDeleteSheetOpen}>
          <DrawerContent>
            <DrawerHeader className="text-left">
              <DrawerTitle>删除「{agent.name}」</DrawerTitle>
              <DrawerDescription className="mt-2 leading-6">
                删除后无法恢复；历史任务、事件和对话仍会保留。
              </DrawerDescription>
            </DrawerHeader>
            <div className="px-4">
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
            </div>
            <DrawerFooter>
              <Button
                variant="destructive"
                size="lg"
                onClick={handleDelete}
                disabled={deleting || impactLoading || Boolean(impactError)}
              >
                {deleting ? '删除中…' : '删除'}
              </Button>
            </DrawerFooter>
          </DrawerContent>
        </Drawer>

        <AgentTestResultDrawer
          open={testDrawerOpen}
          onOpenChange={setTestDrawerOpen}
          result={testResult}
        />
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
    </PageLayout>
  )
}
