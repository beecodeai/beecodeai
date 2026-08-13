import { ChevronRight, FlaskConical, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { MessageDeliveryScriptField } from '@/components/agents/message-delivery-script-field'
import { ModelSelectField, type ModelSelectValue } from '@/components/model-selector'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input } from '@/components/ui'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-rest'
import { isSdkError } from '@/lib/sdk/errors'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { useComputerStore } from '@/services/computer-store'
import { useProviderStore } from '@/services/provider-store'
import { validateSlug } from '@/utils/validation'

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
  const { providers, fetchProviders } = useProviderStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)
  const availableComputers = computers.filter((computer) => computer.deletedAt === null)
  const [computerId, setComputerId] = useState('')
  const [showComputerPicker, setShowComputerPicker] = useState(false)

  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [runtimeType, setRuntimeType] = useState('')
  const [agentKind, setAgentKind] = useState<'local' | 'external'>('local')
  const [message_delivery_script, setMessageDeliveryScript] = useState('')
  const [saving, setSaving] = useState(false)
  const [testing, setTesting] = useState(false)
  const [error, setError] = useState('')

  const [showRuntimePicker, setShowRuntimePicker] = useState(false)
  const [runtimeInfos, setRuntimeInfos] = useState<RuntimeInfo[]>([])
  const [loadingRuntimes, setLoadingRuntimes] = useState(false)
  const [runtimeError, setRuntimeError] = useState('')
  const runtimeRequestGeneration = useRef(0)
  const modelRequestGeneration = useRef(0)

  // 模型选择值（type 决定当前选中的是内置还是自配）
  const [modelValue, setModelValue] = useState<ModelSelectValue>({
    type: 'provider',
    providerId: '',
    builtinModel: '',
  })

  // 内置模型相关状态
  const [builtinModelsInfo, setBuiltinModelsInfo] = useState<RuntimeListModelsResponse | null>(null)
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [computers.length, fetchComputers, providers.length, fetchProviders])

  const fetchRuntimeInfo = useCallback(async (targetComputerId: string) => {
    const generation = ++runtimeRequestGeneration.current
    ++modelRequestGeneration.current
    setRuntimeInfos([])
    setRuntimeType('')
    setRuntimeError('')
    setBuiltinModelsInfo(null)
    setLoadingBuiltinModels(false)
    setModelValue((current) =>
      current.type === 'builtin' ? { type: 'provider', providerId: '', builtinModel: '' } : current,
    )
    setLoadingRuntimes(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const info = await client.computer.runtimeInfo({ computerId: targetComputerId })
      if (generation !== runtimeRequestGeneration.current) return
      setRuntimeInfos(info.items.filter((runtime) => runtime.registered))
    } catch (cause) {
      if (generation !== runtimeRequestGeneration.current) return
      setRuntimeError(getRuntimeErrorMessage(cause))
    } finally {
      if (generation === runtimeRequestGeneration.current) setLoadingRuntimes(false)
    }
  }, [])

  const fetchBuiltinModels = useCallback(async (targetComputerId: string, rt: string) => {
    const generation = ++modelRequestGeneration.current
    setBuiltinModelsInfo(null)
    setRuntimeError('')
    setLoadingBuiltinModels(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const info = await client.runtime.listModels({
        computerId: targetComputerId,
        runtimeType: rt,
      })
      if (generation !== modelRequestGeneration.current) return
      setBuiltinModelsInfo(info)
    } catch (cause) {
      if (generation !== modelRequestGeneration.current) return
      setRuntimeError(getRuntimeErrorMessage(cause))
    } finally {
      if (generation === modelRequestGeneration.current) setLoadingBuiltinModels(false)
    }
  }, [])

  function handleComputerChange(targetComputerId: string) {
    setComputerId(targetComputerId)
    void fetchRuntimeInfo(targetComputerId)
  }

  function handleRuntimeChange(rt: string) {
    setRuntimeType(rt)
    setModelValue((current) =>
      current.type === 'builtin' ? { type: 'provider', providerId: '', builtinModel: '' } : current,
    )
    void fetchBuiltinModels(computerId, rt)
  }

  function handleModelChange(v: ModelSelectValue) {
    setModelValue(v)
  }

  const slugError = slug ? validateSlug(slug, 'ID') : null
  const slugDuplicate = agents.some((a) => a.id === slug)

  const runtimeLabelMap = Object.fromEntries(
    runtimeInfos.map((runtime) => [runtime.type, runtime.name]),
  )
  const runtimeItems: PickerItem[] = runtimeInfos.map((runtime) => ({
    id: runtime.type,
    label: runtime.name,
    subtitle: runtime.version,
  }))

  async function handleSave() {
    const slugErr = validateSlug(slug, 'ID')
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该 ID 已存在')
      return
    }
    if (agentKind === 'external' && !message_delivery_script.trim()) {
      setError('请填写消息发送脚本')
      return
    }
    if (agentKind === 'local' && modelValue.type === 'provider' && !modelValue.providerId) {
      setError('请选择模型')
      return
    }
    setError('')
    setSaving(true)
    try {
      await addAgent({
        id: slug,
        computerId,
        description: description || undefined,
        providerId:
          agentKind === 'local' && modelValue.type === 'provider' ? modelValue.providerId : '',
        builtinModel:
          agentKind === 'local' && modelValue.type === 'builtin' ? modelValue.builtinModel : '',
        runtimeType: agentKind === 'external' ? 'external' : runtimeType,
        message_delivery_script: agentKind === 'external' ? message_delivery_script : null,
      })
      toast.success('Agent 已创建')
      navigate(`/agents/${slug}`, { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleTestDelivery() {
    if (!message_delivery_script.trim()) {
      setError('请填写消息发送脚本')
      return
    }
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const result = await client.agent.testMessageDelivery({ script: message_delivery_script })
      if (!result.ok) throw new Error(result.error || '测试发送失败')
      toast.success(`测试发送成功 (${(result.durationMs / 1000).toFixed(1)}s)`)
    } catch (e) {
      setError(e instanceof Error ? e.message : '测试发送失败')
    } finally {
      setTesting(false)
    }
  }

  const canSave =
    computerId &&
    slug &&
    !validateSlug(slug, 'ID') &&
    !slugDuplicate &&
    (agentKind === 'external'
      ? !!message_delivery_script.trim()
      : !!runtimeType && (modelValue.type === 'provider' ? !!modelValue.providerId : true)) &&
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
              {availableComputers.find((computer) => computer.id === computerId)?.displayName ||
                '选择 Computer'}
            </button>
          </FormField>

          <FormField label="ID" required>
            <Input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="my-agent"
              autoComplete="off"
              error={slugError || (slugDuplicate && !slugError ? '该 ID 已存在' : undefined)}
            />
          </FormField>

          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选，Agent 的描述信息"
            />
          </FormField>

          <FormField label="类型" required>
            <div className="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant={agentKind === 'local' ? 'primary' : 'outline'}
                onClick={() => setAgentKind('local')}
              >
                本地 Agent
              </Button>
              <Button
                type="button"
                variant={agentKind === 'external' ? 'primary' : 'outline'}
                onClick={() => setAgentKind('external')}
              >
                外部 Agent
              </Button>
            </div>
          </FormField>

          {agentKind === 'local' && (
            <FormField label="Runtime">
              <button
                type="button"
                disabled={!computerId || loadingRuntimes}
                onClick={() => setShowRuntimePicker(true)}
                className={cn(
                  'w-full flex items-center justify-between py-2.5 text-sm',
                  runtimeType ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                <span>
                  {loadingRuntimes
                    ? '加载 Runtime...'
                    : runtimeLabelMap[runtimeType] || '选择 Runtime'}
                </span>
                <ChevronRight size={16} className="text-muted-foreground" />
              </button>
              {runtimeError && <p className="mt-1 text-xs text-destructive">{runtimeError}</p>}
            </FormField>
          )}

          {/* ── 模型选择 ── */}
          {agentKind === 'local' && (
            <FormField label="模型" required>
              <ModelSelectField
                value={modelValue}
                onChange={handleModelChange}
                providers={providers}
                builtinModels={builtinModelsInfo}
                loading={loadingBuiltinModels}
              />
            </FormField>
          )}

          {agentKind === 'external' && (
            <MessageDeliveryScriptField
              value={message_delivery_script}
              onChange={setMessageDeliveryScript}
              showPlaceholder
            />
          )}
        </div>
      </div>

      <PageFooter>
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        {agentKind === 'external' && (
          <Button
            variant="outline"
            size="lg"
            className="mb-2 w-full"
            onClick={handleTestDelivery}
            disabled={testing || saving || !message_delivery_script.trim()}
          >
            {testing ? (
              <Loader2 size={16} className="mr-1.5 animate-spin" />
            ) : (
              <FlaskConical size={16} className="mr-1.5" />
            )}
            {testing ? '测试中...' : '测试发送'}
          </Button>
        )}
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
        visible={showComputerPicker}
        title="选择 Computer"
        items={availableComputers.map((computer) => ({
          id: computer.id,
          label: computer.displayName,
          subtitle: computer.id,
        }))}
        selectedId={computerId}
        onSelect={(item) => handleComputerChange(item.id)}
        onClose={() => setShowComputerPicker(false)}
      />

      <PickerModal
        visible={showRuntimePicker}
        title="选择 Runtime"
        items={runtimeItems}
        selectedId={runtimeType}
        onSelect={(item) => handleRuntimeChange(item.id)}
        onClose={() => setShowRuntimePicker(false)}
      />
    </PageLayout>
  )
}
