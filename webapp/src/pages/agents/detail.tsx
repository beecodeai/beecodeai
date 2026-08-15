import { Brain, Copy } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'

import { Button, FormField, Input, Textarea } from '@/components/ui'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-rest'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getComputerLabel } from '@/services/computer-ownership'
import { useComputerStore } from '@/services/computer-store'

import { useProviderStore } from '@/services/provider-store'
import { useRuntimeInfoStore } from '@/services/runtime-info-store'

export function AgentDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { agents, copyAgent, updateAgent, removeAgent, fetchAgents } = useAgentStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const { providers, fetchProviders } = useProviderStore()
  const itemsByComputerId = useRuntimeInfoStore((state) => state.itemsByComputerId)
  const loadingByComputerId = useRuntimeInfoStore((state) => state.loadingByComputerId)
  const errorByComputerId = useRuntimeInfoStore((state) => state.errorByComputerId)
  const fetchRuntimeInfos = useRuntimeInfoStore((state) => state.fetchRuntimeInfos)

  const agent = agents.find((a) => a.id === id)
  const runtimeInfos = agent ? itemsByComputerId[agent.computerId] : undefined
  const runtimeInfo = runtimeInfos?.find((item) => item.type === agent?.runtimeType)
  const isBuiltinRuntime =
    runtimeInfo?.registered === true && runtimeInfo.supportsBuiltinModels === true
  const runtimeLoading = agent ? loadingByComputerId[agent.computerId] === true : false
  const runtimeError = agent ? errorByComputerId[agent.computerId] : null

  const [description, setDescription] = useState(() => agent?.description ?? '')
  const [providerId, setProviderId] = useState(() => agent?.providerId ?? '')
  const [builtinModel, setBuiltinModel] = useState(() => agent?.builtinModel ?? '')
  const [order, setOrder] = useState(() => (agent?.order != null ? String(agent.order) : ''))
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [copyOpen, setCopyOpen] = useState(false)
  const [copyId, setCopyId] = useState('')
  const [copyComputerId, setCopyComputerId] = useState('')
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)

  const [modelValue, setModelValue] = useState<ModelSelectValue>(() => ({
    type: agent?.providerId
      ? 'provider'
      : agent?.builtinModel
        ? 'builtin'
        : isBuiltinRuntime
          ? 'builtin'
          : 'provider',
    providerId: agent?.providerId ?? '',
    builtinModel: agent?.builtinModel ?? '',
  }))

  const [builtinModelsInfo, setBuiltinModelsInfo] = useState<RuntimeListModelsResponse | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | null>(null)

  useEffect(() => {
    fetchAgents()
    if (computers.length === 0) void fetchComputers()
    if (providers.length === 0) fetchProviders()
    if (agent?.computerId) void fetchRuntimeInfos(agent.computerId)
  }, [
    agent?.computerId,
    computers.length,
    fetchAgents,
    fetchComputers,
    fetchProviders,
    fetchRuntimeInfos,
    providers.length,
  ])

  const fetchBuiltinModels = useCallback(
    async (rt: string) => {
      if (!agent || !isBuiltinRuntime) {
        setBuiltinModelsInfo(null)
        return
      }
      setLoadingBuiltinModels(true)
      try {
        const client = getClient()
        if (!client) return
        const info = await client.runtime.listModels({
          computerId: agent.computerId,
          runtimeType: rt,
        })
        setBuiltinModelsInfo(info)
      } catch {
        setBuiltinModelsInfo(null)
      } finally {
        setLoadingBuiltinModels(false)
      }
    },
    [agent, isBuiltinRuntime],
  )

  useEffect(() => {
    if (!agent) return
    setDescription(agent.description ?? '')
    setProviderId(agent.providerId ?? '')
    setBuiltinModel(agent.builtinModel ?? '')
    setOrder(agent.order != null ? String(agent.order) : '')
    setModelValue({
      type: agent.providerId
        ? 'provider'
        : agent.builtinModel
          ? 'builtin'
          : isBuiltinRuntime
            ? 'builtin'
            : 'provider',
      providerId: agent.providerId ?? '',
      builtinModel: agent.builtinModel ?? '',
    })

    fetchBuiltinModels(agent.runtimeType)
  }, [agent, fetchBuiltinModels, isBuiltinRuntime])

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
  }

  async function handleSave() {
    setSaving(true)
    setError('')
    try {
      const orderValue = order.trim() ? Number(order) : null
      await updateAgent(id!, {
        description,
        providerId: modelValue.type === 'provider' ? modelValue.providerId || undefined : undefined,
        builtinModel: modelValue.type === 'builtin' ? modelValue.builtinModel : undefined,
        order: orderValue,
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
    const confirmed = window.confirm(`确定删除 Agent "${agent.id}" 吗？此操作不可撤销。`)
    if (!confirmed) return
    setDeleting(true)
    setError('')
    try {
      await removeAgent(id!)
      toast.success('Agent 已删除')
      navigate('/agents', { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
    } finally {
      setDeleting(false)
    }
  }

  async function handleTest() {
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('未连接 Server')
        return
      }
      const result = await client.agent.selfTest({ id: id! })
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
    description !== agent.description ||
    providerId !== agent.providerId ||
    builtinModel !== (agent.builtinModel ?? '') ||
    order !== (agent.order != null ? String(agent.order) : '')

  const runtimeMetadataReady = runtimeInfos !== undefined && !runtimeLoading && !runtimeError
  const canTest =
    runtimeMetadataReady &&
    runtimeInfo?.registered !== false &&
    (!!agent.providerId || (!agent.providerId && isBuiltinRuntime))

  return (
    <PageLayout>
      <PageHeader title={agent.id} backButton="/agents" />
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <section
            className="flex items-center justify-between gap-4 px-4 py-4"
            aria-labelledby="agent-memory-heading"
          >
            <div>
              <p id="agent-memory-heading" className="text-sm font-medium">
                Memory
              </p>
              <p className="mt-1 text-xs text-muted-foreground">查看 Agent 现在记住了什么</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/agents/${agent.id}/memories`)}
            >
              <Brain size={16} className="mr-1" /> 管理
            </Button>
          </section>

          <div className="flex items-center justify-between gap-4 px-4 py-4">
            <div>
              <p className="text-sm font-medium">复制 Agent</p>
              <p className="mt-1 text-xs text-muted-foreground">
                选择目标 Computer，生成新的 Agent ID
              </p>
            </div>
            <Button variant="outline" size="sm" onClick={() => setCopyOpen(true)}>
              <Copy size={16} className="mr-1" />
              复制
            </Button>
          </div>

          <FormField label="Computer">
            <Input
              type="text"
              value={getComputerLabel(agent.computerId, computers)}
              readOnly
              className="bg-muted/30"
            />
          </FormField>

          <FormField label="ID">
            <Input type="text" value={agent.id} readOnly className="bg-muted/30" />
          </FormField>

          <FormField label="Runtime">
            <Input
              type="text"
              value={getRuntimeLabel(agent.runtimeType, runtimeInfos)}
              readOnly
              className="bg-muted/30"
            />
            {runtimeLoading && <p className="text-xs text-muted-foreground">Runtime 信息加载中</p>}
            {runtimeInfo?.registered === false && (
              <p className="text-xs text-destructive">Runtime 未注册</p>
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
              placeholder="留空则按 ID 排序"
              disabled={saving || deleting}
            />
            <p className="text-xs text-muted-foreground">数字越小越靠前，留空排在最后</p>
          </FormField>

          <FormField label="模型">
            <ModelSelectField
              value={modelValue}
              onChange={handleModelChange}
              providers={providers}
              builtinModels={builtinModelsInfo}
              loading={loadingBuiltinModels}
            />
          </FormField>
        </div>
      </div>

      {copyOpen && (
        <div className="border-t border-border p-4 space-y-3">
          <FormField label="新 Agent ID">
            <Input value={copyId} onChange={(event) => setCopyId(event.target.value)} />
          </FormField>
          <FormField label="目标 Computer">
            <button
              type="button"
              className="w-full rounded-md border border-input px-3 py-2 text-left text-sm"
              onClick={() => setComputerPickerOpen(true)}
            >
              {copyComputerId ? getComputerLabel(copyComputerId, computers) : '选择 Computer'}
            </button>
          </FormField>
          <Button
            className="w-full"
            disabled={!copyId || !copyComputerId}
            onClick={async () => {
              try {
                await copyAgent(agent.id, copyId, copyComputerId)
                toast.success('Agent 已复制')
                navigate(`/agents/${copyId}`)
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
        visible={computerPickerOpen}
        title="选择目标 Computer"
        items={computers
          .filter((computer) => computer.deletedAt === null)
          .map(
            (computer) =>
              ({
                id: computer.id,
                label: computer.displayName,
                subtitle: computer.id,
              }) satisfies PickerItem,
          )}
        selectedId={copyComputerId}
        onSelect={(item) => setCopyComputerId(item.id)}
        onClose={() => setComputerPickerOpen(false)}
      />

      <AgentDetailActions
        error={error}
        saving={saving}
        deleting={deleting}
        testing={testing}
        hasChanges={hasChanges}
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
