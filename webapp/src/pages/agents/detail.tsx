import { Brain } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { AgentDetailActions } from '@/components/agents/agent-detail-actions'
import { AgentTestResultDrawer } from '@/components/agents/agent-test-result-drawer'
import { MessageDeliveryScriptField } from '@/components/agents/message-delivery-script-field'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormField, Input, Textarea } from '@/components/ui'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-rest'
import type { MessageDeliveryTestResult, SelfTestResult } from '@/lib/sdk/index.js'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useDaemonStore } from '@/services/daemon-store'
import { useProviderStore } from '@/services/provider-store'

export function AgentDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { agents, updateAgent, removeAgent, fetchAgents } = useAgentStore()
  const { providers, fetchProviders } = useProviderStore()
  const runtimeInfos = useDaemonStore((s) => s.daemonInfo?.runtimeInfos)

  const isBuiltinRuntime = useCallback(
    (rt: string): boolean => {
      return runtimeInfos?.find((r) => r.type === rt)?.supportsBuiltinModels ?? false
    },
    [runtimeInfos],
  )

  const agent = agents.find((a) => a.id === id)
  const external = agent?.messageDeliveryMode === 'external'

  const [description, setDescription] = useState(() => agent?.description ?? '')
  const [providerId, setProviderId] = useState(() => agent?.providerId ?? '')
  const [builtinModel, setBuiltinModel] = useState(() => agent?.builtinModel ?? '')
  const [order, setOrder] = useState(() => (agent?.order != null ? String(agent.order) : ''))
  const [messageDeliveryScript, setMessageDeliveryScript] = useState(
    () => agent?.messageDeliveryScript ?? '',
  )
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  const [modelValue, setModelValue] = useState<ModelSelectValue>(() => ({
    type: agent?.providerId
      ? 'provider'
      : agent?.builtinModel
        ? 'builtin'
        : isBuiltinRuntime(agent?.runtimeType ?? '')
          ? 'builtin'
          : 'provider',
    providerId: agent?.providerId ?? '',
    builtinModel: agent?.builtinModel ?? '',
  }))

  const [builtinModelsInfo, setBuiltinModelsInfo] = useState<RuntimeListModelsResponse | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | MessageDeliveryTestResult | null>(
    null,
  )

  useEffect(() => {
    fetchAgents()
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [fetchAgents, providers.length, fetchProviders])

  const fetchBuiltinModels = useCallback(async (rt: string) => {
    setLoadingBuiltinModels(true)
    try {
      const client = getClient()
      if (!client) return
      const info = await client.runtime.listModels({ runtime_type: rt })
      setBuiltinModelsInfo(info)
    } catch {
      setBuiltinModelsInfo(null)
    } finally {
      setLoadingBuiltinModels(false)
    }
  }, [])

  useEffect(() => {
    if (!agent) return
    setDescription(agent.description ?? '')
    setProviderId(agent.providerId ?? '')
    setBuiltinModel(agent.builtinModel ?? '')
    setOrder(agent.order != null ? String(agent.order) : '')
    setMessageDeliveryScript(agent.messageDeliveryScript ?? '')
    setModelValue({
      type: agent.providerId
        ? 'provider'
        : agent.builtinModel
          ? 'builtin'
          : isBuiltinRuntime(agent.runtimeType)
            ? 'builtin'
            : 'provider',
      providerId: agent.providerId ?? '',
      builtinModel: agent.builtinModel ?? '',
    })

    if (!external) fetchBuiltinModels(agent.runtimeType)
  }, [agent, external, fetchBuiltinModels, isBuiltinRuntime])

  if (!agent) {
    return (
      <PageLayout>
        <PageHeader title="Agent" backButton />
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
        providerId:
          !external && modelValue.type === 'provider'
            ? modelValue.providerId || undefined
            : undefined,
        builtinModel:
          !external && modelValue.type === 'builtin' ? modelValue.builtinModel : undefined,
        messageDeliveryScript: external ? messageDeliveryScript : undefined,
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
        setError('未连接 daemon')
        return
      }
      const result = external
        ? await client.agent.testMessageDelivery({ script: messageDeliveryScript })
        : await client.agent.selfTest({ id: id! })
      setTestResult(result)
      setTestDrawerOpen(true)
      if (result.ok) {
        toast.success(
          `${external ? '测试发送成功' : '自检通过'} (${(result.duration_ms / 1000).toFixed(1)}s)`,
        )
      } else {
        toast.error(external ? '测试发送失败' : '自检未通过')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : external ? '测试发送失败' : '自检失败')
    } finally {
      setTesting(false)
    }
  }

  const hasChanges =
    description !== agent.description ||
    providerId !== agent.providerId ||
    builtinModel !== (agent.builtinModel ?? '') ||
    messageDeliveryScript !== (agent.messageDeliveryScript ?? '') ||
    order !== (agent.order != null ? String(agent.order) : '')

  const canTest = external
    ? !!messageDeliveryScript.trim()
    : !!agent.providerId || (!agent.providerId && isBuiltinRuntime(agent.runtimeType))

  return (
    <PageLayout>
      <PageHeader title={agent.id} backButton />
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <div className="flex items-center justify-between gap-4 px-4 py-4">
            <div>
              <p className="text-sm font-medium">Memory</p>
              <p className="mt-1 text-xs text-muted-foreground">查看 Agent 现在记住了什么</p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate(`/agents/${agent.id}/memories`)}
            >
              <Brain size={16} className="mr-1" /> 管理
            </Button>
          </div>

          <FormField label="ID">
            <Input type="text" value={agent.id} readOnly className="bg-muted/30" />
          </FormField>

          {!external && (
            <FormField label="Runtime">
              <Input
                type="text"
                value={getRuntimeLabel(agent.runtimeType, runtimeInfos)}
                readOnly
                className="bg-muted/30"
              />
            </FormField>
          )}

          {external && (
            <FormField label="类型">
              <Input type="text" value="外部 Agent" readOnly className="bg-muted/30" />
            </FormField>
          )}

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

          {!external && (
            <FormField label="模型">
              <ModelSelectField
                value={modelValue}
                onChange={handleModelChange}
                providers={providers}
                builtinModels={builtinModelsInfo}
                loading={loadingBuiltinModels}
              />
            </FormField>
          )}

          {external && (
            <MessageDeliveryScriptField
              value={messageDeliveryScript}
              onChange={setMessageDeliveryScript}
            />
          )}
        </div>
      </div>

      <AgentDetailActions
        error={error}
        external={external}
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
        external={external}
        open={testDrawerOpen}
        onOpenChange={setTestDrawerOpen}
        result={testResult}
      />
    </PageLayout>
  )
}
