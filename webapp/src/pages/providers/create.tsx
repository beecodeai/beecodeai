import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useProviderStore } from '@/services/provider-store'
import {
  ProviderFormFields,
  type ProviderFormValues,
  parseProviderModels,
} from './provider-form-fields'
import { ProviderSelfTestSheet } from './provider-self-test-sheet'

const EMPTY_FORM: ProviderFormValues = {
  name: '',
  apiKey: '',
  anthropicUrl: '',
  openaiUrl: '',
  isSupportResponsesApi: false,
  localGatewayEnabled: false,
  modelsText: '',
  order: '',
}

export function ProviderCreate() {
  const navigate = useNavigate()
  const { addProvider, providers } = useProviderStore()
  const [form, setForm] = useState(EMPTY_FORM)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [testOpen, setTestOpen] = useState(false)

  const normalizedName = form.name.trim()
  const nameDuplicate = providers.some(
    (provider) => provider.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )
  const models = parseProviderModels(form.modelsText)

  async function handleSave() {
    if (!normalizedName) return setError('请输入名称')
    if (nameDuplicate) return setError('该名称已存在')
    if (!form.apiKey.trim()) return setError('请输入 API Key')
    if (!form.anthropicUrl.trim() && !form.openaiUrl.trim())
      return setError('请至少填写一个 API 地址')
    if (models.length === 0) return setError('请至少填写一个模型 ID')

    setError('')
    setSaving(true)
    try {
      const provider = await addProvider({
        name: normalizedName,
        apiKey: form.apiKey.trim(),
        anthropicUrl: form.anthropicUrl.trim() || null,
        openaiUrl: form.openaiUrl.trim() || null,
        isSupportResponsesApi: form.openaiUrl.trim() ? form.isSupportResponsesApi : false,
        localGatewayEnabled: form.localGatewayEnabled,
        models,
        order: form.order.trim() ? Number(form.order) : null,
      })
      toast.success('自配模型已创建')
      navigate(`/models/${provider.id}/edit`, { replace: true })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '创建失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader title="创建模型" backButton />
      <div className="flex-1 overflow-auto pb-4">
        <ProviderFormFields
          values={form}
          onChange={(key, value) => setForm((current) => ({ ...current, [key]: value }))}
          nameError={nameDuplicate ? '该名称已存在' : undefined}
        />
      </div>
      <PageFooter>
        {error && (
          <div className="mb-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button
            variant="outline"
            size="lg"
            className="w-24"
            onClick={() => setTestOpen(true)}
            disabled={saving}
          >
            自检
          </Button>
          <Button
            size="lg"
            className="w-24"
            onClick={handleSave}
            disabled={saving || !normalizedName || nameDuplicate}
          >
            {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            创建
          </Button>
        </div>
      </PageFooter>
      <ProviderSelfTestSheet
        open={testOpen}
        onOpenChange={setTestOpen}
        config={{
          apiKey: form.apiKey,
          anthropicUrl: form.anthropicUrl.trim() || null,
          openaiUrl: form.openaiUrl.trim() || null,
          isSupportResponsesApi: form.isSupportResponsesApi,
        }}
        modelIds={models.map((model) => model.id)}
      />
    </PageLayout>
  )
}
