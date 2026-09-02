import { Loader2 } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button, Checkbox, FormField, Input, Textarea } from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'
import { useProviderStore } from '@/services/provider-store'

function parseModels(value: string): Array<{ id: string }> {
  return [
    ...new Set(
      value
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
    ),
  ].map((id) => ({ id }))
}

export function ProviderCreate() {
  const navigate = useNavigate()
  const { addProvider, providers } = useProviderStore()
  const [name, setName] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [anthropicUrl, setAnthropicUrl] = useState('')
  const [openaiUrl, setOpenaiUrl] = useState('')
  const [isSupportResponsesApi, setIsSupportResponsesApi] = useState(false)
  const [modelsText, setModelsText] = useState('')
  const [order, setOrder] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')

  const normalizedName = name.trim()
  const nameDuplicate = providers.some(
    (provider) => provider.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase(),
  )

  async function handleSave() {
    if (!normalizedName) return setError('请输入名称')
    if (nameDuplicate) return setError('该名称已存在')
    if (!apiKey.trim()) return setError('请输入 API Key')
    if (!anthropicUrl.trim() && !openaiUrl.trim()) return setError('请至少填写一个 API 地址')
    if (parseModels(modelsText).length === 0) return setError('请至少填写一个模型 ID')

    setError('')
    setSaving(true)
    try {
      const provider = await addProvider({
        name: normalizedName,
        apiKey: apiKey.trim(),
        anthropicUrl: anthropicUrl.trim() || null,
        openaiUrl: openaiUrl.trim() || null,
        isSupportResponsesApi: openaiUrl.trim() ? isSupportResponsesApi : false,
        models: parseModels(modelsText),
        order: order.trim() ? Number(order) : null,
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
      <PageHeader title="创建自配模型" backButton />
      <div className="flex-1 overflow-auto pb-4">
        <div className="mt-2 divide-y divide-border">
          <FormField label="名称" required>
            <Input
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：OpenRouter"
              error={nameDuplicate ? '该名称已存在' : undefined}
            />
          </FormField>
          <PasswordInput
            id="provider-api-key"
            label="API Key"
            value={apiKey}
            onChange={setApiKey}
            className="px-4 py-3"
            required
          />
          <FormField label="Anthropic API 地址">
            <Input
              value={anthropicUrl}
              onChange={(event) => setAnthropicUrl(event.target.value)}
              placeholder="https://..."
              autoCapitalize="none"
            />
          </FormField>
          <FormField label="OpenAI 兼容 API 地址">
            <Input
              value={openaiUrl}
              onChange={(event) => setOpenaiUrl(event.target.value)}
              placeholder="https://..."
              autoCapitalize="none"
            />
          </FormField>
          <FormField label="Responses API">
            <label
              htmlFor="provider-responses-api"
              className="flex items-center gap-3 py-2 text-sm"
            >
              <Checkbox
                id="provider-responses-api"
                checked={isSupportResponsesApi}
                onCheckedChange={(checked) => setIsSupportResponsesApi(checked === true)}
                disabled={!openaiUrl.trim()}
              />
              支持 OpenAI Responses API
            </label>
          </FormField>
          <FormField label="模型 ID" required>
            <Textarea
              value={modelsText}
              onChange={(event) => setModelsText(event.target.value)}
              placeholder={'每行一个模型，例如：\nclaude-sonnet-4-5\ngpt-5.2[1m]'}
              autoCapitalize="none"
            />
            <p className="text-xs text-muted-foreground">
              每行填写一个具体模型 ID；上下文窗口可写在模型 ID 后，如 [1m]。
            </p>
          </FormField>
          <FormField label="排序">
            <Input
              type="number"
              step="1"
              value={order}
              onChange={(event) => setOrder(event.target.value)}
              placeholder="留空则使用默认排序"
            />
          </FormField>
        </div>
      </div>
      <PageFooter>
        {error && (
          <div className="mb-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            {error}
          </div>
        )}
        <Button
          className="w-full"
          size="lg"
          onClick={handleSave}
          disabled={saving || !normalizedName || nameDuplicate}
        >
          {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
          创建
        </Button>
      </PageFooter>
    </PageLayout>
  )
}
