/**
 * Agent Detail/Edit Page
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 * 支持自配模型 / 内置模型 Tab 切换（仅 CodeBuddy 等 Runtime 支持）。
 */

import {
  CheckCircle,
  ChevronRight,
  FlaskConical,
  Loader2,
  Save,
  Trash2,
  XCircle,
} from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerHeader,
  DrawerTitle,
  FormField,
  Input,
  Textarea,
} from '@/components/ui'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-rest'
import type { SelfTestResult } from '@/lib/sdk/index.js'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'

type ModelTab = 'provider' | 'builtin'

/** 支持内置模型的 Runtime 类型（与 daemon BUILTIN_MODEL_RUNTIME_TYPES 对应） */
const BUILTIN_MODEL_RUNTIME_TYPES = new Set(['codebuddy'])

export function AgentDetail() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { agents, updateAgent, removeAgent, fetchAgents } = useAgentStore()
  const { providers, fetchProviders } = useProviderStore()

  const agent = agents.find((a) => a.id === id)

  const [description, setDescription] = useState(() => agent?.description ?? '')
  const [providerId, setProviderId] = useState(() => agent?.providerId ?? '')
  const [builtinModel, setBuiltinModel] = useState(() => agent?.builtinModel ?? '')
  const [order, setOrder] = useState(() => (agent?.order != null ? String(agent.order) : ''))
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')

  const [showModelPicker, setShowModelPicker] = useState(false)

  // 内置模型相关状态
  const [builtinModelsInfo, setBuiltinModelsInfo] = useState<RuntimeListModelsResponse | null>(null)
  const [activeTab, setActiveTab] = useState<ModelTab>('provider')
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)

  // ── self-test ───────────────────────────────────────────────────────────

  const [testing, setTesting] = useState(false)
  const [testDrawerOpen, setTestDrawerOpen] = useState(false)
  const [testResult, setTestResult] = useState<SelfTestResult | null>(null)

  useEffect(() => {
    fetchAgents()
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [fetchAgents, providers.length, fetchProviders])

  /** 查询内置模型列表 */
  const fetchBuiltinModels = useCallback(async (rt: string) => {
    setLoadingBuiltinModels(true)
    try {
      const client = getClient()
      if (!client) return
      const info = await client.runtime.listModels({ runtime_type: rt })
      setBuiltinModelsInfo(info)
      if (!info.supported) {
        setActiveTab('provider')
      }
    } catch {
      setBuiltinModelsInfo(null)
    } finally {
      setLoadingBuiltinModels(false)
    }
  }, [])

  /** Agent 数据就绪后：初始化内置模型状态 + 默认 Tab */
  useEffect(() => {
    if (!agent) return
    setDescription(agent.description ?? '')
    setProviderId(agent.providerId ?? '')
    setBuiltinModel(agent.builtinModel ?? '')
    setOrder(agent.order != null ? String(agent.order) : '')

    fetchBuiltinModels(agent.runtimeType)

    // 根据 Agent 现有值决定默认 Tab
    if (agent.providerId) {
      setActiveTab('provider')
    } else if (agent.builtinModel) {
      setActiveTab('builtin')
    } else if (BUILTIN_MODEL_RUNTIME_TYPES.has(agent.runtimeType)) {
      // 内置 runtime + 两者都空 → 默认用内置模型 Tab
      setActiveTab('builtin')
    } else {
      setActiveTab('provider')
    }
  }, [agent, fetchBuiltinModels])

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

  const selectedModelLabel =
    activeTab === 'provider' && providerId
      ? getProviderModel(providerId, providers)
        ? `${providerId} (${getProviderModel(providerId, providers)})`
        : providerId
      : ''

  const modelItems: PickerItem[] = providers.map((p) => ({
    id: p.id,
    label: p.id,
    subtitle: getProviderModel(p.id, providers) || '未配置模型',
  }))

  const showTabs = builtinModelsInfo?.supported ?? false
  const isBuiltinLoggedIn = builtinModelsInfo?.loggedIn ?? false

  async function handleSave() {
    setSaving(true)
    setError('')
    try {
      const orderValue = order.trim() ? Number(order) : null
      await updateAgent(id!, {
        description,
        providerId: activeTab === 'provider' ? providerId || undefined : '',
        builtinModel: activeTab === 'builtin' ? builtinModel : '',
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

  async function handleSelfTest() {
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) {
        setError('未连接 daemon')
        return
      }
      const result = await client.agent.selfTest({ id: id! })
      setTestResult(result)
      setTestDrawerOpen(true)
      if (result.ok) {
        toast.success(`自检通过 (${(result.duration_ms / 1000).toFixed(1)}s)`)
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

  const canSelfTest =
    !!agent.providerId || (!agent.providerId && BUILTIN_MODEL_RUNTIME_TYPES.has(agent.runtimeType))

  return (
    <PageLayout>
      <PageHeader title={agent.id} backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID">
            <Input type="text" value={agent.id} readOnly className="bg-muted/30" />
          </FormField>

          <FormField label="Runtime">
            <Input
              type="text"
              value={getRuntimeLabel(agent.runtimeType)}
              readOnly
              className="bg-muted/30"
            />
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

          {/* ── 模型选择 ── */}
          <FormField label="模型">
            {loadingBuiltinModels ? (
              <div className="flex items-center gap-2 py-2.5 text-sm text-muted-foreground">
                <Loader2 size={14} className="animate-spin" />
                <span>加载中...</span>
              </div>
            ) : showTabs ? (
              <div>
                {/* Tab 栏 */}
                <div className="flex bg-muted rounded-lg p-0.5 mb-3">
                  <button
                    type="button"
                    onClick={() => setActiveTab('provider')}
                    className={cn(
                      'flex-1 py-2 text-sm font-medium rounded-md transition-colors',
                      activeTab === 'provider'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground',
                    )}
                  >
                    自配模型
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveTab('builtin')}
                    className={cn(
                      'flex-1 py-2 text-sm font-medium rounded-md transition-colors',
                      activeTab === 'builtin'
                        ? 'bg-background text-foreground shadow-sm'
                        : 'text-muted-foreground',
                    )}
                  >
                    内置模型
                  </button>
                </div>

                {/* Tab 内容 */}
                {activeTab === 'provider' ? (
                  <button
                    type="button"
                    onClick={() => setShowModelPicker(true)}
                    className={cn(
                      'w-full flex items-center justify-between py-2.5 text-sm',
                      selectedModelLabel ? 'text-foreground' : 'text-muted-foreground',
                    )}
                  >
                    <span>{selectedModelLabel || '选择模型'}</span>
                    <ChevronRight size={16} className="text-muted-foreground" />
                  </button>
                ) : isBuiltinLoggedIn ? (
                  <div className="space-y-0.5">
                    {builtinModelsInfo?.models.map((m) => (
                      <label
                        key={m.value}
                        className={cn(
                          'flex items-center gap-3 px-3 py-2.5 rounded-lg cursor-pointer text-sm',
                          builtinModel === m.value
                            ? 'bg-primary/10 text-primary font-medium'
                            : 'text-foreground',
                        )}
                      >
                        <input
                          type="radio"
                          name="builtinModel"
                          value={m.value}
                          checked={builtinModel === m.value}
                          onChange={() => setBuiltinModel(m.value)}
                          className="sr-only"
                        />
                        <span
                          className={cn(
                            'w-4 h-4 rounded-full border-2 flex items-center justify-center shrink-0',
                            builtinModel === m.value
                              ? 'border-primary'
                              : 'border-muted-foreground/30',
                          )}
                        >
                          {builtinModel === m.value && (
                            <span className="w-2 h-2 rounded-full bg-primary" />
                          )}
                        </span>
                        <div className="flex-1 min-w-0">
                          <div className="truncate">{m.displayName}</div>
                          {m.description && (
                            <div className="text-xs text-muted-foreground truncate">
                              {m.description}
                            </div>
                          )}
                        </div>
                      </label>
                    ))}
                  </div>
                ) : (
                  <div className="py-3 text-sm text-muted-foreground">
                    {builtinModelsInfo?.emptyMessage || '暂无可用的内置模型'}
                  </div>
                )}
              </div>
            ) : (
              /* 不支持内置模型的 Runtime */
              <button
                type="button"
                onClick={() => setShowModelPicker(true)}
                className={cn(
                  'w-full flex items-center justify-between py-2.5 text-sm',
                  selectedModelLabel ? 'text-foreground' : 'text-muted-foreground',
                )}
              >
                <span>{selectedModelLabel || '选择模型'}</span>
                <ChevronRight size={16} className="text-muted-foreground" />
              </button>
            )}
          </FormField>
        </div>
      </div>

      <PageFooter className="space-y-2">
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        <Button
          variant="primary"
          size="lg"
          className="w-full"
          onClick={handleSave}
          disabled={!hasChanges || saving}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          <Save size={16} className="mr-1.5" />
          保存
        </Button>
        <Button
          variant="outline"
          size="lg"
          className="w-full"
          onClick={handleSelfTest}
          disabled={testing || deleting || saving || !canSelfTest}
        >
          {testing && <Loader2 size={16} className="animate-spin mr-1.5" />}
          {!testing && <FlaskConical size={16} className="mr-1.5" />}
          {testing ? '自检中...' : '自检'}
        </Button>
        <Button
          variant="outline"
          size="lg"
          className="w-full border-destructive/30 text-destructive"
          onClick={handleDelete}
          disabled={deleting}
        >
          {deleting && <Loader2 size={16} className="animate-spin mr-1.5" />}
          <Trash2 size={16} className="mr-1.5" />
          删除 Agent
        </Button>
      </PageFooter>

      <PickerModal
        visible={showModelPicker}
        title="选择模型"
        items={modelItems}
        selectedId={providerId}
        onSelect={(item) => setProviderId(item.id)}
        onClose={() => setShowModelPicker(false)}
      />

      {/* ── 自检结果（底部抽屉）─────────────────────────────────────── */}
      <Drawer open={testDrawerOpen} onOpenChange={setTestDrawerOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>自检结果</DrawerTitle>
          </DrawerHeader>
          {testResult && (
            <div className="px-4 pb-4 space-y-3">
              {/* 状态 */}
              <div className="flex items-center gap-2">
                {testResult.ok ? (
                  <CheckCircle size={20} className="text-green-500" />
                ) : (
                  <XCircle size={20} className="text-destructive" />
                )}
                <span
                  className={
                    testResult.ok ? 'text-green-600 font-medium' : 'text-destructive font-medium'
                  }
                >
                  {testResult.ok ? '自检通过' : '自检失败'}
                </span>
                <span className="text-sm text-muted-foreground">
                  ({(testResult.duration_ms / 1000).toFixed(1)}s)
                </span>
              </div>

              {/* Agent 回复 — 无论成功失败都展示（可能有部分输出的调试信息） */}
              {testResult.agent_comment && (
                <div className="rounded-lg border border-border bg-muted/30 p-3 max-h-80 overflow-auto">
                  <MarkdownRenderer content={testResult.agent_comment} />
                </div>
              )}

              {/* 错误信息 */}
              {testResult.error && (
                <div className="rounded-lg bg-destructive/10 text-destructive text-sm p-3">
                  {testResult.error}
                </div>
              )}
            </div>
          )}
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
