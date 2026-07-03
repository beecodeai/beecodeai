/**
 * Provider Create Page — 创建模型配置
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮。
 * ID + 排序 + env key-value 编辑器（6 个预设 key + 自定义）。
 */

import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { EnvKvEditor, filterEmpty } from '@/components/env-kv-editor'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, FormField, Input } from '@/components/ui'
import { PROVIDER_PRESET_GROUPS } from '@/services/model-presets'
import { useProviderStore } from '@/services/provider-store'

const SLUG_REGEX = /^[a-zA-Z0-9]([a-zA-Z0-9._-]*[a-zA-Z0-9])?$/

function validateSlug(value: string): string | null {
  if (!value) return '请输入 Provider ID'
  if (value === '.' || value === '..') return 'ID 不能是 "." 或 ".."'
  if (!SLUG_REGEX.test(value))
    return 'ID 只能包含字母、数字、点、下划线、连字符，且以字母或数字开头和结尾'
  return null
}

export function ProviderCreate() {
  const navigate = useNavigate()
  const { addProvider, providers } = useProviderStore()

  const [slug, setSlug] = useState('')
  const [env, setEnv] = useState<Record<string, string>>({})
  const [order, setOrder] = useState<string>('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const slugError = slug ? validateSlug(slug) : null
  const slugDuplicate = providers.some((p) => p.id === slug)

  async function handleSave() {
    const slugErr = validateSlug(slug)
    if (slugErr) {
      setError(slugErr)
      return
    }
    if (slugDuplicate) {
      setError('该 Provider ID 已存在')
      return
    }
    setError('')
    setSaving(true)
    try {
      // 过滤空值后保存
      const filtered = filterEmpty(env)
      const orderValue = order.trim() ? Number(order) : null
      await addProvider({
        id: slug,
        env: Object.keys(filtered).length > 0 ? filtered : undefined,
        order: orderValue,
      })
      toast.success('模型配置已创建')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  const canSave = slug && !validateSlug(slug) && !slugDuplicate && !saving

  return (
    <PageLayout>
      <PageHeader title="创建模型" backButton />

      {/* Form */}
      <div className="flex-1 overflow-auto pb-4">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID" required>
            <Input
              type="text"
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              placeholder="my-provider"
              autoComplete="off"
              error={
                slugError || (slugDuplicate && !slugError ? '该 Provider ID 已存在' : undefined)
              }
            />
            <p className="text-xs text-muted-foreground mt-1">英文标识，如 glm51、ds、claude</p>
          </FormField>

          <FormField label="排序">
            <Input
              type="number"
              step="1"
              value={order}
              onChange={(e) => setOrder(e.target.value)}
              placeholder="留空则按 ID 排序"
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground">数字越小越靠前，留空排在最后</p>
          </FormField>
        </div>

        {/* 环境变量区：按 AI 协议分组，作为页面视觉重点 */}
        <section className="mt-6">
          <div className="px-4 mb-2 flex items-baseline gap-2">
            <h2 className="text-[13px] font-semibold text-foreground">环境变量</h2>
            <span className="text-xs text-muted-foreground">配置 AI 协议与凭证</span>
          </div>
          <EnvKvEditor
            value={env}
            onChange={setEnv}
            disabled={saving}
            presetGroups={PROVIDER_PRESET_GROUPS}
          />
        </section>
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
    </PageLayout>
  )
}
