import { Brain, Copy } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'

import { Button, FormField, Input, Textarea } from '@/components/ui'
import { formatModelApi } from '@/lib/model-api-labels'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { ModelApi } from '@/lib/schemas/provider-api'
import type { AgentModelOptions } from '@/lib/schemas/runtime-api'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'
import { useMemoryPoolStore } from '@/services/memory-pool-store'

import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'
import { parsePositiveIdParam } from '@/utils/task-id'

export function AgentDetail() {
  const { id: idParam } = useParams<{ id: string }>()
  const id = parsePositiveIdParam(idParam)
  const navigate = useNavigate()
  const { agents, copyAgent, updateAgent, removeAgent, fetchAgents } = useAgentStore()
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

  const agent = agents.find((a) => a.id === id)
  const runtimeInfos = agent ? itemsByComputerId[agent.computerId] : undefined
  const runtimeInfo = runtimeInfos?.find((item) => item.type === agent?.runtimeType)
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
  const [order, setOrder] = useState(() => (agent?.order != null ? String(agent.order) : ''))
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [copyOpen, setCopyOpen] = useState(false)
  const [copyName, setCopyName] = useState('')
  const [copyComputerId, setCopyComputerId] = useState<number | null>(null)
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const [memoryPoolPickerOpen, setMemoryPoolPickerOpen] = useState(false)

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
  const [modelApiPickerOpen, setModelApiPickerOpen] = useState(false)
  const [reasoningPickerOpen, setReasoningPickerOpen] = useState(false)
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
    async (rt: string) => {
      const generation = ++modelRequestGeneration.current
      if (!agent || runtimeInfo?.registered !== true || runtimeInfo.availability !== 'available') {
        setModelOptions(null)
        setLoadingBuiltinModels(false)
        return
      }
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) return
        const info = await client.agent.modelOptions({
          computerId: agent.computerId,
          runtimeType: rt,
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
    [agent, runtimeInfo?.availability, runtimeInfo?.registered],
  )

  useEffect(() => {
    if (!agent) return
    setName(agent.name)
    setDescription(agent.description ?? '')
    setProviderId(agent.providerId ?? null)
    setBuiltinModel(agent.builtinModel ?? '')
    setModelId(agent.modelId)
    setModelApi(agent.modelApi)
    setReasoningEffort(agent.reasoningEffort)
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

    fetchBuiltinModels(agent.runtimeType)
  }, [agent, fetchBuiltinModels])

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
    const confirmed = window.confirm(`确定删除 Agent“${agent.name}”吗？此操作不可撤销。`)
    if (!confirmed) return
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
      if (result.ok) {
        toast.success(`自检通过 (${(result.durationMs / 1000).toFixed(1)}s)`)
      } else {
        toast.error('自检未通过')
      }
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
      <PageHeader title={agent.name} backButton="/agents" />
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

          <div className="flex items-center justify-between gap-4 px-4 py-4">
            <div>
              <p className="text-sm font-medium">复制 Agent</p>
              <p className="mt-1 text-xs text-muted-foreground">
                选择目标 Computer，并为副本填写名称
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={() => setCopyOpen(true)}>
              <Copy size={16} className="mr-1" />
              复制
            </Button>
          </div>

          <FormField label="名称" required>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
          </FormField>

          <FormField label="Computer">
            <Input
              type="text"
              value={getComputerLabel(agent.computerId, computers)}
              readOnly
              className="bg-muted/30"
            />
          </FormField>

          <FormField label="ID">
            <Input type="text" value={String(agent.id)} readOnly className="bg-muted/30" />
          </FormField>

          <FormField label="Runtime">
            <Input
              type="text"
              value={getRuntimeLabel(agent.runtimeType, runtimeInfos)}
              readOnly
              className="bg-muted/30"
            />
            {runtimeLoading && <p className="text-xs text-muted-foreground">Runtime 信息加载中</p>}
            {runtimeInfo?.registered === false && runtimeInfo.availability !== 'unavailable' && (
              <p className="text-xs text-destructive">Runtime 未注册</p>
            )}
            {runtimeInfo?.availability === 'unavailable' && (
              <p className="text-xs text-destructive">
                {runtimeInfo.unavailableReason ?? 'Runtime 不可用'}
              </p>
            )}
            {runtimeError && (
              <div className="flex items-center justify-between gap-3 text-xs text-destructive">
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
          </FormField>

          <FormField label="描述">
            <Textarea
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选，Agent 的描述信息"
              autoHeight
            />
          </FormField>

          <FormField label="排序">
            <Input
              type="number"
              step="1"
              value={order}
              onChange={(e) => setOrder(e.target.value)}
              placeholder="留空则使用默认排序"
              disabled={saving || deleting}
            />
            <p className="text-xs text-muted-foreground">数字越小越靠前，留空排在最后</p>
          </FormField>

          <FormField label="模型">
            <ModelSelectField
              value={modelValue}
              onChange={handleModelChange}
              providers={compatibleProviders}
              builtinModels={modelOptions?.builtinModels ?? null}
              runtimeType={agent.runtimeType}
              computerId={agent.computerId}
              onBuiltinModelsRefresh={() => fetchBuiltinModels(agent.runtimeType)}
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
                onClick={() => setModelApiPickerOpen(true)}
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
              disabled={!modelOptions}
              onClick={() => setReasoningPickerOpen(true)}
            >
              <span>{reasoningEffort ?? '默认'}</span>
              <span aria-hidden="true">›</span>
            </button>
          </FormField>
        </div>
      </div>

      {copyOpen && (
        <div className="border-t border-border p-4 space-y-3">
          <FormField label="新 Agent 名称">
            <Input value={copyName} onChange={(event) => setCopyName(event.target.value)} />
          </FormField>
          <FormField label="目标 Computer">
            <button
              type="button"
              className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => setComputerPickerOpen(true)}
            >
              {copyComputerId !== null
                ? getComputerLabel(copyComputerId, computers)
                : '选择 Computer'}
            </button>
          </FormField>
          <Button
            className="w-full"
            disabled={!copyName.trim() || copyComputerId === null}
            onClick={async () => {
              try {
                const copied = await copyAgent(agent.id, copyName.trim(), copyComputerId!)
                toast.success('Agent 已复制')
                navigate(`/agents/${copied.id}`)
              } catch (e) {
                setError(e instanceof Error ? e.message : '复制失败')
              }
            }}
          >
            确认复制
          </Button>
        </div>
      )}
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

      <PickerModal
        visible={computerPickerOpen}
        title="选择目标 Computer"
        items={computers
          .filter((computer) => computer.deletedAt === null)
          .map(
            (computer) =>
              ({
                id: computer.id,
                label: computer.name,
                subtitle: undefined,
              }) satisfies PickerItem,
          )}
        selectedId={copyComputerId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setCopyComputerId(item.id)
        }}
        onClose={() => setComputerPickerOpen(false)}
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
        onDelete={handleDelete}
      />

      <AgentTestResultDrawer
        open={testDrawerOpen}
        onOpenChange={setTestDrawerOpen}
        result={testResult}
      />
    </PageLayout>
  )
}
