import { Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input } from '@/components/ui'
import { formatModelApi } from '@/lib/model-api-labels'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import { isSdkError } from '@/lib/sdk/errors'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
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
  const addAgent = useAgentStore((s) => s.addAgent)
  const agents = useAgentStore((s) => s.agents)
  const providers = useProviderStore((state) => state.providers)
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const pools = useMemoryPoolStore((state) => state.pools)
  const fetchPools = useMemoryPoolStore((state) => state.fetchPools)
  const [computerId, setComputerId] = useState<number | null>(null)
  const [showComputerPicker, setShowComputerPicker] = useState(false)
  const [memoryPoolId, setMemoryPoolId] = useState<number | null>(null)
  const [showMemoryPoolPicker, setShowMemoryPoolPicker] = useState(false)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [runtimeType, setRuntimeType] = useState('')
  const [saving, setSaving] = useState(false)

  const [showRuntimePicker, setShowRuntimePicker] = useState(false)
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [runtimeError, setRuntimeError] = useState('')
  const [runtimeInfos, setRuntimeInfos] = useState<RuntimeInfo[]>([])
  const runtimeRequestGeneration = useRef(0)
  const modelRequestGeneration = useRef(0)

  // 模型选择值（type 决定当前选中的是内置还是自配）
  const [modelValue, setModelValue] = useState<ModelSelectValue>({
    type: 'provider',
    providerId: null,
    modelId: null,
    builtinModel: '',
  })

  const [modelOptions, setModelOptions] = useState<AgentModelOptions | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [modelApi, setModelApi] = useState<ModelApi | null>(null)
  const [reasoningEffort, setReasoningEffort] = useState<string | null>(null)
  const [showModelApiPicker, setShowModelApiPicker] = useState(false)
  const [showReasoningPicker, setShowReasoningPicker] = useState(false)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
    if (pools.length === 0) void fetchPools()
  }, [computers.length, fetchComputers, fetchPools, pools.length])

  const fetchRuntimeInfo = useCallback(async (targetComputerId: number) => {
    const generation = ++runtimeRequestGeneration.current
    ++modelRequestGeneration.current
    setRuntimeInfos([])
    setRuntimeType('')
    setRuntimeError('')
    setModelOptions(null)
    setModelApi(null)
    setReasoningEffort(null)
    setLoadingBuiltinModels(false)
    setModelValue((current) =>
      current.type === 'builtin'
        ? { type: 'provider', providerId: null, modelId: null, builtinModel: '' }
        : current,
    )
    setLoadingRuntimes(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const info = await client.computer.runtimeInfo({ computerId: targetComputerId })
      if (generation !== runtimeRequestGeneration.current) return
      setRuntimeInfos(
        info.items.filter((runtime) => runtime.registered && runtime.availability === 'available'),
      )
    } catch (cause) {
      if (generation !== runtimeRequestGeneration.current) return
      setRuntimeError(getRuntimeErrorMessage(cause))
    } finally {
      if (generation === runtimeRequestGeneration.current) setLoadingRuntimes(false)
    }
  }, [])

  const fetchBuiltinModels = useCallback(async (targetComputerId: number, rt: string) => {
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
      setReasoningEffort(info.reasoningEfforts[0] ?? null)
    } catch (cause) {
      if (generation !== modelRequestGeneration.current) return
      setRuntimeError(getRuntimeErrorMessage(cause))
    } finally {
      if (generation === modelRequestGeneration.current) setLoadingBuiltinModels(false)
    }
  }, [])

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

  const runtimeItems: PickerItem[] = runtimeInfos.map((runtime) => ({
    id: runtime.type,
    label: runtime.name,
    subtitle: runtime.version,
  }))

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
        runtimeType,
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
          <FormField label="Computer" required>
            <button
              type="button"
              className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => setShowComputerPicker(true)}
            >
              {availableComputers.find((computer) => computer.id === computerId)?.name ||
                '选择 Computer'}
            </button>
          </FormField>

          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如：代码助手"
              autoComplete="off"
              error={nameDuplicate ? '该名称已存在' : undefined}
            />
          </FormField>

          <FormField label="记忆池">
            <button
              type="button"
              className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => setShowMemoryPoolPicker(true)}
            >
              {memoryPoolId === null
                ? '新建独立池（默认）'
                : (pools.find((pool) => pool.id === memoryPoolId)?.name ?? '选择记忆池')}
            </button>
            <p className="text-xs text-muted-foreground">选择已有池可继承其中的长期 Memory</p>
          </FormField>

          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选，Agent 的描述信息"
            />
          </FormField>

          <FormField label="Runtime" required>
            <button
              type="button"
              disabled={!computerId || loadingRuntimes}
              onClick={() => setShowRuntimePicker(true)}
              className="w-full flex items-center justify-between py-2.5 text-sm"
            >
              <span>{loadingRuntimes ? '加载 Runtime...' : runtimeType || '选择 Runtime'}</span>
              <span aria-hidden="true">›</span>
            </button>
            {runtimeError && <p className="mt-1 text-xs text-destructive">{runtimeError}</p>}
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
          <FormField label="接口协议" required>
            {modelValue.type === 'builtin' || availableModelApis.length <= 1 ? (
              <div className="py-2.5 text-sm">
                {modelValue.type === 'builtin'
                  ? 'Runtime 内置'
                  : availableModelApis[0]
                    ? formatModelApi(availableModelApis[0])
                    : '无兼容接口协议'}
              </div>
            ) : (
              <button
                type="button"
                className="flex w-full items-center justify-between py-2.5 text-sm"
                onClick={() => setShowModelApiPicker(true)}
              >
                <span>{modelApi ? formatModelApi(modelApi) : '选择接口协议'}</span>
                <span aria-hidden="true">›</span>
              </button>
            )}
          </FormField>
          <FormField label="推理强度">
            <button
              type="button"
              className="flex w-full items-center justify-between py-2.5 text-sm"
              onClick={() => setShowReasoningPicker(true)}
              disabled={!modelOptions}
            >
              <span>{reasoningEffort ?? '默认'}</span>
              <span aria-hidden="true">›</span>
            </button>
          </FormField>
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
