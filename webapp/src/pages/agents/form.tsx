/**
 * AgentForm — Agent 创建/编辑共用页面
 *
 * 路由 /agents/create 与 /agents/:id 渲染同一个组件：
 * 无 id = 创建（从 copySource 初始化）；有 id = 编辑（加载 Agent、自检、删除、复制）。
 */
import { Brain, Copy, Loader2, Minus, Plus } from 'lucide-react'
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
  Textarea,
} from '@/components/ui'
import { formatModelApi } from '@/lib/model-api-labels'
import { isRuntimeSelectable, runtimeAvailabilityText } from '@/lib/runtime-availability'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { isSdkError } from '@/lib/sdk/errors'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { formatToolsMode, type ToolsMode } from '@/lib/tools-mode-labels'
import { getClient } from '@/services/agent-client'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { tasksAffectedByAgent } from '@/services/deletion-impact'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'

function getRuntimeErrorMessage(cause: unknown): string {
  if (isSdkError(cause) && cause.code === 'ComputerOffline') return '电脑离线'
  if (isSdkError(cause) && cause.code === 'RuntimeUnavailable') {
    return 'Runtime 信息当前不可用'
  }
  return cause instanceof Error ? cause.message : 'Runtime 信息加载失败'
}

/** 推荐项排第一；推荐不在有效列表（如运行时不支持）时原样返回。 */
function promoteRecommended(
  list: ModelApi[],
  recommended: ModelApi | null | undefined,
): ModelApi[] {
  if (!recommended || !list.includes(recommended)) return list
  return [recommended, ...list.filter((api) => api !== recommended)]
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
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const bindAgent = useMemoryPoolStore((state) => state.bindAgent)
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
  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const modelRequestGeneration = useRef(0)

  const [modelApiPickerOpen, setModelApiPickerOpen] = useState(false)
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false)
  const [toolsModePickerOpen, setToolsModePickerOpen] = useState(false)
  const [memoryPoolPickerOpen, setMemoryPoolPickerOpen] = useState(false)

  // ── 创建态：本地选择 Computer / Runtime / 记忆池 ──
  const [createComputerId, setCreateComputerId] = useState<number | null>(
    copySource?.computerId ?? null,
  )
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [createMemoryPoolId, setCreateMemoryPoolId] = useState<number | null>(null)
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
    if (pools.length === 0) void fetchPools()
    if (canManageAgent && agent?.computerId !== undefined) void fetchRuntimeInfos(agent.computerId)
  }, [
    agent?.computerId,
    canManageAgent,
    computers.length,
    fetchAgents,
    fetchComputers,
    fetchPools,
    fetchRuntimeInfos,
    isEdit,
    pools.length,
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
        if (!client) throw new Error('未连接 Server')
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
    async (
      targetComputerId: number,
      rt: string,
      preserveSelection = false,
      providerId?: number | null,
    ) => {
      const generation = ++createModelRequestGeneration.current
      setModelOptions(null)
      setCreateRuntimeError('')
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const info = await client.agent.modelOptions({
          computerId: targetComputerId,
          runtimeType: rt,
          ...(providerId === undefined || providerId === null ? {} : { providerId }),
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
    async (targetComputerId: number, targetRuntimeType: string, providerId?: number | null) => {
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
          ...(providerId === undefined || providerId === null ? {} : { providerId }),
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
        setCreateRuntimeError('源 Agent 的 Runtime 当前不可用，请重新选择 Runtime')
        return
      }
      void fetchCreateBuiltinModels(
        copySource.computerId,
        copySource.runtimeType,
        true,
        copySource.providerId,
      )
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
    void fetchEditBuiltinModels(editComputerId, editRuntimeType, agent?.providerId)
  }, [agent?.providerId, editComputerId, editRuntimeType, fetchEditBuiltinModels, isEdit])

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

  async function refreshModelOptionsForProvider(providerId: number) {
    const targetComputerId = isEdit ? editComputerId : createComputerId
    const targetRuntimeType = isEdit ? editRuntimeType : createRuntimeType
    if (targetComputerId === undefined || targetComputerId === null || !targetRuntimeType) return
    const generationRef = isEdit ? modelRequestGeneration : createModelRequestGeneration
    const generation = ++generationRef.current
    setLoadingBuiltinModels(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const info = await client.agent.modelOptions({
        computerId: targetComputerId,
        runtimeType: targetRuntimeType,
        providerId,
      })
      if (generation !== generationRef.current) return
      setModelOptions(info)
      const provider = providers.find((item) => item.id === providerId)
      const available = info.modelApis.filter((api) => provider?.modelApis.includes(api))
      setModelApi(promoteRecommended(available, info.recommendedModelApi ?? null)[0] ?? null)
    } catch {
      // 推荐获取失败不阻塞表单：保留当前选择。
    } finally {
      if (generation === generationRef.current) setLoadingBuiltinModels(false)
    }
  }

  function handleModelChange(v: ModelSelectValue) {
    setModelValue(v)
    setProviderId(v.providerId)
    setBuiltinModel(v.builtinModel)
    setModelId(v.modelId)
    if (v.type === 'builtin' || v.providerId === null) {
      setModelApi(null)
      return
    }
    const provider = providers.find((item) => item.id === v.providerId)
    setModelApi(modelOptions?.modelApis.find((api) => provider?.modelApis.includes(api)) ?? null)
    void refreshModelOptionsForProvider(v.providerId)
  }

  // 协议候选与有效性：推荐项排第一，且推荐需在有效列表内（运行时不支持时原样返回）。
  const selectedProvider = providers.find((provider) => provider.id === modelValue.providerId)
  const availableModelApis =
    modelValue.type === 'provider'
      ? promoteRecommended(
          modelOptions?.modelApis.filter((api) => selectedProvider?.modelApis.includes(api)) ?? [],
          modelOptions?.recommendedModelApi ?? null,
        )
      : []
  const recommendedModelApi =
    modelValue.type === 'provider' &&
    modelOptions?.recommendedModelApi != null &&
    availableModelApis.includes(modelOptions.recommendedModelApi)
      ? modelOptions.recommendedModelApi
      : null
  const protocolStale =
    modelValue.type === 'provider' &&
    modelOptions !== null &&
    modelApi !== null &&
    !availableModelApis.includes(modelApi)
  const protocolInvalid = modelValue.type === 'provider' && (modelApi === null || protocolStale)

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
                reasoningEffort,
              }
            : {}),
          // 工具模式独立于模型选择：null 与 ptc 行为一致，归一化后比较，避免多发字段。
          ...((toolsMode ?? 'ptc') !== (agent.toolsMode ?? 'ptc') ? { toolsMode } : {}),
        })
        // 保存后留在本页；清掉 hydration 守卫，用服务端实体重灌表单以清除 dirty
        hydratedAgentId.current = null
        toast.success('保存成功')
      } catch (e) {
        setError(e instanceof Error ? e.message : '保存失败')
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
        memoryPoolId: createMemoryPoolId ?? undefined,
        description: description || undefined,
        providerId:
          modelValue.type === 'provider' ? (modelValue.providerId ?? undefined) : undefined,
        builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
        modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
        modelApi: modelValue.type === 'provider' ? modelApi : null,
        reasoningEffort,
        toolsMode,
        runtimeType: createRuntimeType,
        order: order.trim() ? Number(order) : null,
      })
      toast.success('Agent 已创建')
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
      toast.success('Agent 已删除')
      navigate('/agents', { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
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
      setImpactError(cause instanceof Error ? cause.message : '影响范围加载失败')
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
        setError('未连接 Server')
        return
      }
      const result = await client.agent.selfTest({ id: agent.id })
      setTestResult(result)
      setTestDrawerOpen(true)
    } catch (e) {
      setError(e instanceof Error ? e.message : '自检失败')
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
  // 记忆池按目标 Computer owner 过滤：超管给他人电脑建 Agent 时只列目标 owner 的池
  const compatiblePools = pools.filter(
    (pool) => targetOwnerId !== undefined && pool.ownerUserId === targetOwnerId,
  )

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
        void fetchEditBuiltinModels(editComputerId, editRuntimeType, modelValue.providerId)
      }
      return
    }
    if (createComputerId !== null)
      void fetchCreateBuiltinModels(
        createComputerId,
        createRuntimeType,
        false,
        modelValue.providerId,
      )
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
        {isEdit && <p className="mt-1 text-xs text-muted-foreground">Agent ID：{agent?.id}</p>}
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
        placeholder="可选，Agent 的描述信息"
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
      <div className="flex gap-3 px-4 py-3">
        <div className="min-w-0 flex-1">
          <span className="mb-2 block text-xs text-muted-foreground">接口协议</span>
          {protocolStale ? (
            <div className="rounded-[var(--radius)] border border-input px-3 py-2 text-sm">
              <div className="truncate">{modelApi ? formatModelApi(modelApi) : ''}</div>
              <div className="mt-1 text-xs text-amber-600">当前协议已不适用，请重新选择</div>
            </div>
          ) : modelValue.type === 'builtin' || availableModelApis.length <= 1 ? (
            <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
              {modelValue.type === 'builtin'
                ? 'Runtime 内置'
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
          subtitle: mode === 'ptc' ? '能力和标准模式相同，更高效更省Token' : '功能完整的编码 Agent',
        }))}
        selectedId={toolsMode ?? 'ptc'}
        onSelect={(item) => setToolsMode(item.id as ToolsMode)}
        onClose={() => setToolsModePickerOpen(false)}
      />
    </>
  )

  if (isEdit) {
    if (!agent) {
      return (
        <PageLayout>
          <PageHeader title="Agent" backButton="/agents" />
          <div className="flex-1 flex flex-col items-center justify-center px-6 gap-3">
            <p className="text-muted-foreground text-sm">Agent 不存在</p>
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
              aria-label="复制 Agent"
              onClick={() => navigate('/agents/create', { state: { copyFrom: agent } })}
            >
              <Copy size={16} className="mr-1" />
              复制
            </Button>
          }
        />
        <div className="flex-1 overflow-auto">
          <fieldset disabled={!canManageAgent} className="mt-2 min-w-0 divide-y divide-border">
            <section
              className="flex items-center justify-between gap-4 px-4 py-4"
              aria-labelledby="agent-memory-heading"
            >
              <div>
                <p id="agent-memory-heading" className="text-sm font-medium">
                  记忆池
                </p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {agent.memoryPoolId === null
                    ? '未绑定记忆池，Agent 运行时不注入长期记忆'
                    : (pools.find((pool) => pool.id === agent.memoryPoolId)?.name ??
                      `#${agent.memoryPoolId}`)}
                </p>
              </div>
              <div className="flex gap-2">
                <Button variant="outline" size="sm" onClick={() => setMemoryPoolPickerOpen(true)}>
                  更换
                </Button>
                {agent.memoryPoolId !== null && (
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => navigate(`/memory-pools/${agent.memoryPoolId}`)}
                  >
                    <Brain size={16} className="mr-1" /> 管理
                  </Button>
                )}
              </div>
            </section>

            {nameOrderRow}

            <div className="flex gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <span className="mb-2 block text-xs text-muted-foreground">Computer</span>
                <div className="flex h-11 items-center rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                  <span className="min-w-0 truncate">
                    {getComputerLabel(agent.computerId, computers)}
                  </span>
                </div>
              </div>
              <div className="min-w-0 flex-1">
                <span className="mb-2 block text-xs text-muted-foreground">Runtime</span>
                <div className="flex h-11 items-center truncate rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                  {getRuntimeLabel(agent.runtimeType)}
                </div>
                {runtimeLoading && (
                  <p className="mt-1 text-xs text-muted-foreground">Runtime 信息加载中</p>
                )}
                {runtimeInfo?.registered === false &&
                  runtimeInfo.availability !== 'unavailable' && (
                    <p className="mt-1 text-xs text-destructive">Runtime 未注册</p>
                  )}
                {runtimeInfo?.availability === 'unavailable' && (
                  <p className="mt-1 text-xs text-destructive">
                    {runtimeInfo.unavailableReason ?? 'Runtime 不可用'}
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

        <PickerModal
          visible={memoryPoolPickerOpen}
          title="更换记忆池"
          items={compatiblePools.map((pool) => ({
            id: pool.id,
            label: pool.name,
            subtitle: `${agents.filter((item) => item.memoryPoolId === pool.id).length} 个 Agent 共用`,
          }))}
          selectedId={agent.memoryPoolId}
          onSelect={(item) => {
            if (typeof item.id !== 'number' || item.id === agent.memoryPoolId) return
            void bindAgent(agent.id, item.id)
              .then(() => toast.success('记忆池已更换；已运行的 Session 不会热更新'))
              .catch((cause: unknown) =>
                toast.error(cause instanceof Error ? cause.message : '换绑失败'),
              )
          }}
          onClose={() => setMemoryPoolPickerOpen(false)}
        />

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
                删除后无法恢复；历史任务、事件和 Session 仍会保留。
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
      <PageHeader title="创建 Agent" backButton />

      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          {nameOrderRow}

          <div className="flex gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                Computer<span className="ml-0.5 text-destructive">*</span>
              </span>
              <button
                type="button"
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm"
                onClick={() => setShowComputerPicker(true)}
              >
                <span className="truncate">
                  {availableComputers.find((computer) => computer.id === createComputerId)?.name ||
                    '选择 Computer'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                Runtime<span className="ml-0.5 text-destructive">*</span>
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
                      : '选择 Runtime'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>
          {createRuntimeError && (
            <p className="px-4 pb-3 text-xs text-destructive">{createRuntimeError}</p>
          )}

          {descriptionField}

          <FormField label="记忆池">
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm"
              onClick={() => setMemoryPoolPickerOpen(true)}
            >
              <span className="truncate">
                {createMemoryPoolId === null
                  ? '新建独立池（默认）'
                  : (pools.find((pool) => pool.id === createMemoryPoolId)?.name ?? '选择记忆池')}
              </span>
              <span aria-hidden="true">›</span>
            </button>
            <p className="text-xs text-muted-foreground">选择已有池可继承其中的长期 Memory</p>
          </FormField>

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
        title="选择 Computer"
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
        visible={memoryPoolPickerOpen}
        title="选择记忆池"
        items={[
          { id: 'new', label: '新建独立池', subtitle: '使用 Agent 名称创建' },
          ...compatiblePools.map((pool) => ({
            id: pool.id,
            label: pool.name,
            subtitle: '继承已有 Memory',
          })),
        ]}
        selectedId={createMemoryPoolId ?? 'new'}
        onSelect={(item) => setCreateMemoryPoolId(typeof item.id === 'number' ? item.id : null)}
        onClose={() => setMemoryPoolPickerOpen(false)}
      />

      <PickerModal
        visible={showRuntimePicker}
        title="选择 Runtime"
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
