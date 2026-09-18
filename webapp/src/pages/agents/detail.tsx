import { Brain, Copy, Minus, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { PickerModal } from '@/components/picker-modal'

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
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { formatToolsMode, type ToolsMode } from '@/lib/tools-mode-labels'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { tasksAffectedByAgent } from '@/services/deletion-impact'
import { useMemoryPoolStore } from '@/services/memory-pool-store'

import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function AgentDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const { agents, updateAgent, removeAgent, fetchAgents } = useAgentStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const providers = useProviderStore((state) => state.providers)
  const itemsByComputerId = useRuntimeInfoStore((state) => state.itemsByComputerId)
  const loadingByComputerId = useRuntimeInfoStore((state) => state.loadingByComputerId)
  const errorByComputerId = useRuntimeInfoStore((state) => state.errorByComputerId)
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const bindAgent = useMemoryPoolStore((state) => state.bindAgent)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)

  const agent = agents.find((a) => a.id === id)
  const computerId = agent?.computerId
  const runtimeType = agent?.runtimeType
  const runtimeInfos = computerId !== undefined ? itemsByComputerId[computerId] : undefined
  const runtimeInfo = runtimeInfos?.find((item) => item.type === runtimeType)
  const isBuiltinRuntime =
    runtimeInfo?.registered === true &&
    runtimeInfo.availability === 'available' &&
    runtimeInfo.supportsBuiltinModels === true
  const runtimeLoading = agent ? loadingByComputerId[agent.computerId] === true : false
  const runtimeError = agent ? errorByComputerId[agent.computerId] : null

  const [name, setName] = useState(() => agent?.name ?? '')
  const [description, setDescription] = useState(() => agent?.description ?? '')
  const [providerId, setProviderId] = useState<number | null>(() => agent?.providerId ?? null)
  const [builtinModel, setBuiltinModel] = useState(() => agent?.builtinModel ?? '')
  const [modelId, setModelId] = useState<string | null>(() => agent?.modelId ?? null)
  const [modelApi, setModelApi] = useState<ModelApi | null>(() => agent?.modelApi ?? null)
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(
    () => agent?.reasoningEffort ?? null,
  )
  const [toolsMode, setToolsMode] = useState<ToolsMode | null>(() => agent?.toolsMode ?? null)
  const [order, setOrder] = useState(() => (agent?.order != null ? String(agent.order) : ''))
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [memoryPoolPickerOpen, setMemoryPoolPickerOpen] = useState(false)
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')

  const [modelValue, setModelValue] = useState<ModelSelectValue>(() =>
    agent?.providerId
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
          builtinModel: agent?.builtinModel ?? '',
        },
  )

  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const modelRequestGeneration = useRef(0)
  const hydratedAgentId = useRef<number | null>(null)
  const [modelApiPickerOpen, setModelApiPickerOpen] = useState(false)
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false)
  const [toolsModePickerOpen, setToolsModePickerOpen] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | null>(null)

  useEffect(() => {
    fetchAgents()
    if (computers.length === 0) void fetchComputers()
    if (pools.length === 0) void fetchPools()
    if (agent?.computerId) void fetchRuntimeInfos(agent.computerId)
  }, [
    agent?.computerId,
    computers.length,
    fetchAgents,
    fetchComputers,
    fetchPools,
    fetchRuntimeInfos,
    pools.length,
  ])

  const fetchBuiltinModels = useCallback(
    async (targetComputerId: number, targetRuntimeType: string) => {
      const generation = ++modelRequestGeneration.current
      if (runtimeInfo?.registered !== true || runtimeInfo.availability !== 'available') {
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
    [runtimeInfo?.availability, runtimeInfo?.registered],
  )

  useEffect(() => {
    if (!agent || hydratedAgentId.current === agent.id) return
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
  }, [agent])

  useEffect(() => {
    if (computerId !== undefined && runtimeType !== undefined)
      void fetchBuiltinModels(computerId, runtimeType)
  }, [computerId, runtimeType, fetchBuiltinModels])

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

  function handleModelChange(v: ModelSelectValue) {
    setModelValue(v)
    setProviderId(v.providerId)
    setBuiltinModel(v.builtinModel)
    setModelId(v.modelId)
    if (v.type === 'builtin') {
      setModelApi(null)
      return
    }
    const provider = providers.find((item) => item.id === v.providerId)
    setModelApi(modelOptions?.modelApis.find((api) => provider?.modelApis.includes(api)) ?? null)
  }

  async function handleSave() {
    if (!agent) return
    if (
      modelSelectionChanged &&
      modelValue.type === 'provider' &&
      (modelValue.providerId === null || modelValue.modelId === null || modelApi === null)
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
        // 工具模式独立于模型选择：`null` 与 `ptc` 行为一致，归一化后比较，避免多发字段。
        ...((toolsMode ?? 'ptc') !== (agent.toolsMode ?? 'ptc') ? { toolsMode } : {}),
      })
      toast.success('保存成功')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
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
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await refreshTaskLists(undefined, { throwOnError: true })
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
      toast.success(`自检通过 (${(result.durationMs / 1000).toFixed(1)}s)`)
    } catch (e) {
      setError(e instanceof Error ? e.message : '自检失败')
    } finally {
      setTesting(false)
    }
  }

  const hasChanges =
    name.trim() !== agent.name ||
    description !== agent.description ||
    providerId !== agent.providerId ||
    builtinModel !== (agent.builtinModel ?? '') ||
    modelId !== agent.modelId ||
    modelApi !== agent.modelApi ||
    reasoningEffort !== agent.reasoningEffort ||
    (toolsMode ?? 'ptc') !== (agent.toolsMode ?? 'ptc') ||
    order !== (agent.order != null ? String(agent.order) : '')
  const modelSelectionChanged =
    providerId !== agent.providerId ||
    builtinModel !== (agent.builtinModel ?? '') ||
    modelId !== agent.modelId ||
    modelApi !== agent.modelApi ||
    reasoningEffort !== agent.reasoningEffort
  const canSave =
    !modelSelectionChanged ||
    modelValue.type === 'builtin' ||
    (modelValue.providerId !== null && modelValue.modelId !== null && modelApi !== null)

  const runtimeMetadataReady = runtimeInfos !== undefined && !runtimeLoading && !runtimeError
  const canTest =
    runtimeMetadataReady &&
    runtimeInfo?.registered === true &&
    runtimeInfo.availability === 'available' &&
    (!!agent.providerId || (!agent.providerId && isBuiltinRuntime))
  const compatibleProviders = providers.filter((provider) =>
    provider.modelApis.some((api) => modelOptions?.modelApis.includes(api)),
  )
  const availableModelApis =
    modelValue.type === 'provider'
      ? (modelOptions?.modelApis.filter((api) =>
          providers
            .find((provider) => provider.id === modelValue.providerId)
            ?.modelApis.includes(api),
        ) ?? [])
      : []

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
        <div className="mt-2 divide-y divide-border">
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

          <div className="flex gap-3 px-4 py-3">
            <label htmlFor="agent-name" className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                名称<span className="ml-0.5 text-destructive">*</span>
              </span>
              <Input
                id="agent-name"
                value={name}
                onChange={(event) => setName(event.target.value)}
              />
              <p className="mt-1 text-xs text-muted-foreground">Agent ID：{agent.id}</p>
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
                  disabled={saving || deleting}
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
                  disabled={saving || deleting}
                  className="min-w-0 flex-1 bg-transparent px-1 text-center text-base outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                <button
                  type="button"
                  aria-label="排序加一"
                  className="flex w-10 shrink-0 items-center justify-center border-l border-input text-muted-foreground active:bg-muted"
                  onClick={() => setOrder(String((Number(order) || 0) + 1))}
                  disabled={saving || deleting}
                >
                  <Plus size={16} />
                </button>
              </span>
            </div>
          </div>

          <div className="flex gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">Computer</span>
              <div className="flex h-11 items-center truncate rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                {getComputerLabel(agent.computerId, computers)}
              </div>
            </div>
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">Runtime</span>
              <div className="flex h-11 items-center truncate rounded-[var(--radius)] bg-muted/30 px-3 text-sm">
                {getRuntimeLabel(agent.runtimeType, runtimeInfos)}
              </div>
              {runtimeLoading && (
                <p className="mt-1 text-xs text-muted-foreground">Runtime 信息加载中</p>
              )}
              {runtimeInfo?.registered === false && runtimeInfo.availability !== 'unavailable' && (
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

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选，Agent 的描述信息"
              className="min-h-[120px]"
              autoHeight
            />
          </FormField>

          <FormField label="模型">
            <ModelSelectField
              value={modelValue}
              onChange={handleModelChange}
              providers={compatibleProviders}
              builtinModels={modelOptions?.builtinModels ?? null}
              runtimeType={agent.runtimeType}
              computerId={agent.computerId}
              onBuiltinModelsRefresh={() => fetchBuiltinModels(agent.computerId, agent.runtimeType)}
              loading={loadingBuiltinModels}
            />
          </FormField>
          <div className="flex gap-3 px-4 py-3">
            <div className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                接口协议<span className="ml-0.5 text-destructive">*</span>
              </span>
              {modelValue.type === 'builtin' || availableModelApis.length <= 1 ? (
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
        </div>
      </div>
      <PickerModal
        visible={modelApiPickerOpen}
        title="选择接口协议"
        items={availableModelApis.map((api) => ({
          id: api,
          label: formatModelApi(api),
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
      <PickerModal
        visible={memoryPoolPickerOpen}
        title="更换记忆池"
        items={pools.map((pool) => ({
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
        hasChanges={hasChanges && canSave}
        canTest={canTest}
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
