/**
 * Agent Create Page
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 * 支持自配模型 / 内置模型 Tab 切换（仅 CodeBuddy 等 Runtime 支持）。
 */

import { ChevronRight, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input } from '@/components/ui'
import { RUNTIME_LABEL_MAP } from '@/lib/runtime-labels'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-rest'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'
import { validateSlug } from '@/utils/validation'

type ModelTab = 'provider' | 'builtin'

export function AgentCreate() {
  const navigate = useNavigate()
  const addAgent = useAgentStore((s) => s.addAgent)
  const agents = useAgentStore((s) => s.agents)
  const { providers, fetchProviders } = useProviderStore()

  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [providerId, setProviderId] = useState('')
  const [builtinModel, setBuiltinModel] = useState('')
  const [runtimeType, setRuntimeType] = useState('claude')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [showModelPicker, setShowModelPicker] = useState(false)
  const [showRuntimePicker, setShowRuntimePicker] = useState(false)

  // 内置模型相关状态
  const [builtinModelsInfo, setBuiltinModelsInfo] = useState<RuntimeListModelsResponse | null>(null)
  const [activeTab, setActiveTab] = useState<ModelTab>('provider')
  const [loadingBuiltinModels, setLoadingBuiltinModels] = useState(false)

  useEffect(() => {
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [providers.length, fetchProviders])

  /** Runtime 变更时查询内置模型列表 */
  const fetchBuiltinModels = useCallback(async (rt: string) => {
    setLoadingBuiltinModels(true)
    try {
      const client = getClient()
      if (!client) return
      const info = await client.runtime.listModels({ runtime_type: rt })
      setBuiltinModelsInfo(info)
      // 仅 supported 时显示内置模型 Tab
      if (!info.supported) {
        setActiveTab('provider')
      }
    } catch {
      setBuiltinModelsInfo(null)
    } finally {
      setLoadingBuiltinModels(false)
    }
  }, [])

  /** Runtime 选择变更 */
  function handleRuntimeChange(rt: string) {
    setRuntimeType(rt)
    fetchBuiltinModels(rt)
  }

  const slugError = slug ? validateSlug(slug, 'ID') : null
  const slugDuplicate = agents.some((a) => a.id === slug)

  const selectedModelLabel =
    activeTab === 'provider' && providerId
      ? getProviderModel(providerId, providers)
        ? `${providerId} (${getProviderModel(providerId, providers)})`
        : providerId
      : ''

  const runtimeLabelMap = RUNTIME_LABEL_MAP

  const runtimeItems: PickerItem[] = Object.entries(RUNTIME_LABEL_MAP).map(([id, label]) => ({
    id,
    label,
  }))

  const modelItems: PickerItem[] = providers.map((p) => ({
    id: p.id,
    label: p.id,
    subtitle: getProviderModel(p.id, providers) || '未配置模型',
  }))

  const showTabs = builtinModelsInfo?.supported ?? false
  const isBuiltinLoggedIn = builtinModelsInfo?.loggedIn ?? false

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
    if (activeTab === 'provider' && !providerId) {
      setError('请选择模型')
      return
    }
    setError('')
    setSaving(true)
    try {
      await addAgent({
        id: slug,
        description: description || undefined,
        providerId: activeTab === 'provider' ? providerId : '',
        builtinModel: activeTab === 'builtin' ? builtinModel : undefined,
        runtimeType,
      })
      toast.success('Agent 已创建')
      navigate(`/agents/${slug}`, { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  const canSave =
    slug &&
    !validateSlug(slug, 'ID') &&
    !slugDuplicate &&
    (activeTab === 'provider' ? !!providerId : true) &&
    !saving

  return (
    <PageLayout>
      <PageHeader title="创建 Agent" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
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

          <FormField label="Runtime">
            <button
              type="button"
              onClick={() => setShowRuntimePicker(true)}
              className={cn(
                'w-full flex items-center justify-between py-2.5 text-sm',
                runtimeType ? 'text-foreground' : 'text-muted-foreground',
              )}
            >
              <span>{runtimeLabelMap[runtimeType] || '选择 Runtime'}</span>
              <ChevronRight size={16} className="text-muted-foreground" />
            </button>
          </FormField>

          {/* ── 模型选择 ── */}
          <FormField label="模型" required>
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
              /* 不支持内置模型的 Runtime：和之前一样的 Provider 下拉 */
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

      <PageFooter>
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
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
        visible={showModelPicker}
        title="选择模型"
        items={modelItems}
        selectedId={providerId}
        onSelect={(item) => setProviderId(item.id)}
        onClose={() => setShowModelPicker(false)}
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
