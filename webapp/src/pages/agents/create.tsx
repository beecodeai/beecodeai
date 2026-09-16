import { Loader2, Minus, Plus } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import { formatModelApi } from '@/lib/model-api-labels'
import { isRuntimeSelectable, runtimeAvailabilityText } from '@/lib/runtime-availability'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { isSdkError } from '@/lib/sdk/errors'
import { formatToolsMode, type ToolsMode } from '@/lib/tools-mode-labels'
import { getClient } from '@/services/agent-client'
import { type AgentConfig, useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'
import { useProviderStore } from '@/services/provider-store'

function getRuntimeErrorMessage(cause: unknown): string {
  if (isSdkError(cause) && cause.code === 'ComputerOffline') return '电脑离线'
  if (isSdkError(cause) && cause.code === 'RuntimeUnavailable') {
    return 'Runtime 信息当前不可用'
  }
  return cause instanceof Error ? cause.message : 'Runtime 信息加载失败'
}

export function AgentCreate() {
  const navigate = useNavigate()
  const location = useLocation()
  const copySource = (location.state as { copyFrom?: AgentConfig } | null)?.copyFrom
  const addAgent = useAgentStore((s) => s.addAgent)
  const agents = useAgentStore((s) => s.agents)
  const providers = useProviderStore((state) => state.providers)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const [computerId, setComputerId] = useState<number | null>(copySource?.computerId ?? null)
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [memoryPoolId, setMemoryPoolId] = useState<number | null>(copySource?.memoryPoolId ?? null)
  const [showMemoryPoolPicker, setShowMemoryPoolPicker] = useState(false)

  const [name, setName] = useState('')
  const [description, setDescription] = useState(copySource?.description ?? '')
  const [runtimeType, setRuntimeType] = useState(copySource?.runtimeType ?? '')
  const [order, setOrder] = useState(
    copySource?.order === null || copySource?.order === undefined ? '' : String(copySource.order),
  )
  const [saving, setSaving] = useState(false)

  const [showRuntimePicker, setShowRuntimePicker] = useState(false)
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [runtimeError, setRuntimeError] = useState('')
  const [runtimeInfos, setRuntimeInfos] = useState<RuntimeInfo[]>([])
  const runtimeRequestGeneration = useRef(0)
  const modelRequestGeneration = useRef(0)

  // 模型选择值（type 决定当前选中的是内置还是自配）
  const [modelValue, setModelValue] = useState<ModelSelectValue>(() =>
    copySource?.providerId
      ? {
          type: 'provider',
          providerId: copySource.providerId,
          modelId: copySource.modelId,
          builtinModel: '',
        }
      : {
          type: 'builtin',
          providerId: null,
          modelId: null,
          builtinModel: copySource?.builtinModel ?? '',
        },
  )

  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [modelApi, setModelApi] = useState<ModelApi | null>(copySource?.modelApi ?? null)
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(
    copySource?.reasoningEffort ?? null,
  )
  const [toolsMode, setToolsMode] = useState<ToolsMode | null>(copySource?.toolsMode ?? null)
  const [showModelApiPicker, setShowModelApiPicker] = useState(false)
  const [showReasoningPicker, setShowReasoningPicker] = useState(false)
  const [showToolsModePicker, setShowToolsModePicker] = useState(false)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
    if (pools.length === 0) void fetchPools()
  }, [computers.length, fetchComputers, fetchPools, pools.length])

  const fetchRuntimeInfo = useCallback(
    async (targetComputerId: number, preserveSelection = false): Promise<RuntimeInfo[] | null> => {
      const generation = ++runtimeRequestGeneration.current
      ++modelRequestGeneration.current
      setRuntimeInfos([])
      setRuntimeError('')
      setModelOptions(null)
      setLoadingBuiltinModels(false)
      if (!preserveSelection) {
        setRuntimeType('')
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
        const info = await client.computer.runtimeInfo({ computerId: targetComputerId })
        if (generation !== runtimeRequestGeneration.current) return null
        setRuntimeInfos(info.items)
        return info.items
      } catch (cause) {
        if (generation !== runtimeRequestGeneration.current) return null
        setRuntimeError(getRuntimeErrorMessage(cause))
        return null
      } finally {
        if (generation === runtimeRequestGeneration.current) setLoadingRuntimes(false)
      }
    },
    [],
  )

  const fetchBuiltinModels = useCallback(
    async (targetComputerId: number, rt: string, preserveSelection = false) => {
      const generation = ++modelRequestGeneration.current
      setModelOptions(null)
      setRuntimeError('')
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) throw new Error('未连接 Server')
        const info = await client.agent.modelOptions({
          computerId: targetComputerId,
          runtimeType: rt,
        })
        if (generation !== modelRequestGeneration.current) return
        setModelOptions(info)
        if (!preserveSelection) {
          setReasoningEffort(info.reasoningEfforts[0] ?? null)
          setToolsMode(info.toolsModes?.[0] ?? null)
        }
      } catch (cause) {
        if (generation !== modelRequestGeneration.current) return
        setRuntimeError(getRuntimeErrorMessage(cause))
      } finally {
        if (generation === modelRequestGeneration.current) setLoadingBuiltinModels(false)
      }
    },
    [],
  )

  const copyInitialized = useRef(false)
  useEffect(() => {
    if (!copySource || copyInitialized.current) return
    copyInitialized.current = true
    void fetchRuntimeInfo(copySource.computerId, true).then((available) => {
      if (!available) return
      const sourceRuntime = available.find((runtime) => runtime.type === copySource.runtimeType)
      if (!sourceRuntime || !isRuntimeSelectable(sourceRuntime)) {
        setRuntimeError('源 Agent 的 Runtime 当前不可用，请重新选择 Runtime')
        return
      }
      void fetchBuiltinModels(copySource.computerId, copySource.runtimeType, true)
    })
  }, [copySource, fetchBuiltinModels, fetchRuntimeInfo])

  function handleComputerChange(targetComputerId: number) {
    setComputerId(targetComputerId)
    void fetchRuntimeInfo(targetComputerId)
  }

  function handleRuntimeChange(rt: string) {
    setRuntimeType(rt)
    setModelValue((current) =>
      current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current,
    )
    if (computerId !== null) void fetchBuiltinModels(computerId, rt)
  }

  function handleModelChange(v: ModelSelectValue) {
    setModelValue(v)
    if (v.type === 'builtin') {
      setModelApi(null)
      return
    }
    const provider = providers.find((item) => item.id === v.providerId)
    setModelApi(modelOptions?.modelApis.find((api) => provider?.modelApis.includes(api)) ?? null)
  }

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

  const normalizedName = name.trim()
  const nameDuplicate = agents.some(
    (agent) => agent.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  const runtimeItems: PickerItem[] = runtimeInfos.map((runtime) => {
    const selectable = isRuntimeSelectable(runtime)
    return {
      id: runtime.type,
      label: runtime.name,
      subtitle: selectable ? runtimeAvailabilityText(runtime) : undefined,
      disabled: !selectable,
      disabledDescription: selectable ? undefined : runtimeAvailabilityText(runtime),
    }
  })

  async function handleSave() {
    if (!normalizedName || nameDuplicate || computerId === null) return
    if (
      modelValue.type === 'provider' &&
      (modelValue.providerId === null || modelValue.modelId === null || modelApi === null)
    )
      return
    setSaving(true)
    try {
      const agent = await addAgent({
        name: normalizedName,
        computerId,
        memoryPoolId: memoryPoolId ?? undefined,
        description: description || undefined,
        providerId:
          modelValue.type === 'provider' ? (modelValue.providerId ?? undefined) : undefined,
        builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : '',
        modelId: modelValue.type === 'provider' ? modelValue.modelId : null,
        modelApi: modelValue.type === 'provider' ? modelApi : null,
        reasoningEffort,
        toolsMode,
        runtimeType,
        order: order.trim() ? Number(order) : null,
      })
      toast.success('Agent 已创建')
      navigate(`/agents/${agent.id}`, { replace: true })
    } catch {
      throw new Error('创建失败')
    } finally {
      setSaving(false)
    }
  }

  const canSave =
    computerId !== null &&
    normalizedName.length > 0 &&
    !nameDuplicate &&
    !!runtimeType &&
    runtimeInfos.some((runtime) => runtime.type === runtimeType && isRuntimeSelectable(runtime)) &&
    (modelValue.type === 'provider'
      ? modelValue.providerId !== null && modelValue.modelId !== null && modelApi !== null
      : true) &&
    !saving

  return (
    <PageLayout>
      <PageHeader title="创建 Agent" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <div className="flex gap-3 px-4 py-3">
            <label htmlFor="agent-name" className="min-w-0 flex-1">
              <span className="mb-2 block text-xs text-muted-foreground">
                名称<span className="ml-0.5 text-destructive">*</span>
              </span>
              <Input
                id="agent-name"
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：代码助手"
                autoComplete="off"
                autoFocus={Boolean(copySource)}
                error={nameDuplicate ? '该名称已存在' : undefined}
              />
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
                  className="min-w-0 flex-1 bg-transparent px-1 text-center text-base outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
                />
                <button
                  type="button"
                  aria-label="排序加一"
                  className="flex w-10 shrink-0 items-center justify-center border-l border-input text-muted-foreground active:bg-muted"
                  onClick={() => setOrder(String((Number(order) || 0) + 1))}
                >
                  <Plus size={16} />
                </button>
              </span>
            </div>
          </div>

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
                  {availableComputers.find((computer) => computer.id === computerId)?.name ||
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
                disabled={!computerId || loadingRuntimes}
                onClick={() => setShowRuntimePicker(true)}
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm disabled:opacity-50"
              >
                <span className="truncate">
                  {loadingRuntimes
                    ? '加载中...'
                    : (runtimeInfos.find((runtime) => runtime.type === runtimeType)?.name ??
                        runtimeType) ||
                      '选择 Runtime'}
                </span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>
          {runtimeError && <p className="px-4 pb-3 text-xs text-destructive">{runtimeError}</p>}

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选，Agent 的描述信息"
              className="min-h-[120px]"
              autoHeight
            />
          </FormField>

          <FormField label="记忆池">
            <button
              type="button"
              className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-left text-sm"
              onClick={() => setShowMemoryPoolPicker(true)}
            >
              <span className="truncate">
                {memoryPoolId === null
                  ? '新建独立池（默认）'
                  : (pools.find((pool) => pool.id === memoryPoolId)?.name ?? '选择记忆池')}
              </span>
              <span aria-hidden="true">›</span>
            </button>
            <p className="text-xs text-muted-foreground">选择已有池可继承其中的长期 Memory</p>
          </FormField>

          {/* ── 模型选择 ── */}
          <FormField label="模型" required>
            <ModelSelectField
              value={modelValue}
              onChange={handleModelChange}
              providers={compatibleProviders}
              builtinModels={modelOptions?.builtinModels ?? null}
              runtimeType={runtimeType}
              computerId={computerId}
              onBuiltinModelsRefresh={() =>
                computerId === null ? undefined : fetchBuiltinModels(computerId, runtimeType)
              }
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
                  onClick={() => setShowModelApiPicker(true)}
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
                onClick={() => setShowReasoningPicker(true)}
                disabled={!modelOptions}
              >
                <span className="truncate">{reasoningEffort ?? '默认'}</span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          </div>
          {(modelOptions?.toolsModes?.length ?? 0) > 0 && (
            <div className="px-4 pb-3">
              <span className="mb-2 block text-xs text-muted-foreground">工具模式</span>
              <button
                type="button"
                className="flex h-11 w-full items-center justify-between rounded-[var(--radius)] border border-input px-3 text-sm"
                onClick={() => setShowToolsModePicker(true)}
              >
                <span className="truncate">{formatToolsMode(toolsMode)}</span>
                <span aria-hidden="true">›</span>
              </button>
            </div>
          )}
        </div>
      </div>

      <PageFooter>
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleSave}
          disabled={!canSave}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          创建
        </Button>
      </PageFooter>

      <PickerModal
        visible={showModelApiPicker}
        title="选择接口协议"
        items={availableModelApis.map((api) => ({
          id: api,
          label: formatModelApi(api),
        }))}
        selectedId={modelApi}
        onSelect={(item) => {
          if (typeof item.id === 'string') setModelApi(item.id as ModelApi)
        }}
        onClose={() => setShowModelApiPicker(false)}
      />
      <PickerModal
        visible={showReasoningPicker}
        title="选择推理强度"
        items={(modelOptions?.reasoningEfforts ?? [null]).map((effort) => ({
          id: effort ?? 'default',
          label: effort ?? '默认',
        }))}
        selectedId={reasoningEffort ?? 'default'}
        onSelect={(item) => setReasoningEffort(item.id === 'default' ? null : String(item.id))}
        onClose={() => setShowReasoningPicker(false)}
      />
      <PickerModal
        visible={showToolsModePicker}
        title="选择工具模式"
        items={(modelOptions?.toolsModes ?? []).map((mode) => ({
          id: mode,
          label: formatToolsMode(mode),
          subtitle: mode === 'ptc' ? '只暴露 run_code，模型用程序组合多步' : '只暴露 DSH 原生工具',
        }))}
        selectedId={toolsMode ?? 'native'}
        onSelect={(item) => setToolsMode(item.id as ToolsMode)}
        onClose={() => setShowToolsModePicker(false)}
      />
      <PickerModal
        visible={showComputerPicker}
        title="选择 Computer"
        items={availableComputers.map((computer) => ({
          id: computer.id,
          label: computer.name,
          subtitle: undefined,
        }))}
        selectedId={computerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') handleComputerChange(item.id)
        }}
        onClose={() => setShowComputerPicker(false)}
      />

      <PickerModal
        visible={showMemoryPoolPicker}
        title="选择记忆池"
        items={[
          { id: 'new', label: '新建独立池', subtitle: '使用 Agent 名称创建' },
          ...pools.map((pool) => ({ id: pool.id, label: pool.name, subtitle: '继承已有 Memory' })),
        ]}
        selectedId={memoryPoolId ?? 'new'}
        onSelect={(item) => setMemoryPoolId(typeof item.id === 'number' ? item.id : null)}
        onClose={() => setShowMemoryPoolPicker(false)}
      />

      <PickerModal
        visible={showRuntimePicker}
        title="选择 Runtime"
        items={runtimeItems}
        selectedId={runtimeType}
        onSelect={(item) => {
          if (typeof item.id === 'string') handleRuntimeChange(item.id)
        }}
        onClose={() => setShowRuntimePicker(false)}
      />
    </PageLayout>
  )
}
