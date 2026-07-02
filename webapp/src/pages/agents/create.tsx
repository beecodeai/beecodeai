/**
 * Agent Create Page
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮，使用 shadcn Input。
 */

import { ChevronRight, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import { Button, FormField, Input } from '@/components/ui'
import { cn } from '@/lib/utils'
import { useAgentStore } from '@/services/agent-store'
import { getProviderModel } from '@/services/provider-manager'
import { useProviderStore } from '@/services/provider-store'

const SLUG_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/

function validateSlug(value: string): string | null {
  if (!value) return '请输入 ID'
  if (value === '.' || value === '..') return 'ID 不能是 "." 或 ".."'
  if (!SLUG_REGEX.test(value))
    return 'ID 只能包含字母、数字、点、下划线、连字符，且以字母或数字开头和结尾'
  return null
}

export function AgentCreate() {
  const navigate = useNavigate()
  const addAgent = useAgentStore((s) => s.addAgent)
  const agents = useAgentStore((s) => s.agents)
  const { providers, fetchProviders } = useProviderStore()

  const [slug, setSlug] = useState('')
  const [description, setDescription] = useState('')
  const [providerId, setProviderId] = useState('')
  const [runtimeType, setRuntimeType] = useState('claude')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const [showModelPicker, setShowModelPicker] = useState(false)
  const [showRuntimePicker, setShowRuntimePicker] = useState(false)

  useEffect(() => {
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [providers.length, fetchProviders])

  const slugError = slug ? validateSlug(slug) : null
  const slugDuplicate = agents.some((a) => a.id === slug)

  const selectedModelLabel =
    providerId && providers.length > 0
      ? getProviderModel(providerId, providers)
        ? `${providerId} (${getProviderModel(providerId, providers)})`
        : providerId
      : ''

  const runtimeLabelMap: Record<string, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    opencode: 'OpenCode',
  }

  const runtimeItems: PickerItem[] = [
    { id: 'claude', label: 'Claude Code', subtitle: 'Anthropic Claude Agent SDK' },
    { id: 'codex', label: 'Codex', subtitle: 'OpenAI Codex CLI' },
    { id: 'opencode', label: 'OpenCode', subtitle: 'OpenCode SDK (460+ forks)' },
  ]

  const modelItems: PickerItem[] = providers.map((p) => ({
    id: p.id,
    label: p.id,
    subtitle: getProviderModel(p.id, providers) || '未配置模型',
  }))

  async function handleSave() {
    const slugErr = validateSlug(slug)
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该 ID 已存在')
      return
    }
    if (!providerId) {
      setError('请选择模型')
      return
    }
    setError('')
    setSaving(true)
    try {
      await addAgent({
        id: slug,
        description: description || undefined,
        providerId,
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

  const canSave = slug && !validateSlug(slug) && !slugDuplicate && providerId && !saving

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

          <FormField label="模型" required>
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
        onSelect={(item) => setRuntimeType(item.id)}
        onClose={() => setShowRuntimePicker(false)}
      />
    </PageLayout>
  )
}
