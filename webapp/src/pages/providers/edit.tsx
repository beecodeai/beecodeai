import { Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import {
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FormField,
  Input,
  Textarea,
} from '@/components/ui'
import { PasswordInput } from '@/components/ui/password-input'
import type { ProviderDetailResponse } from '@/lib/schemas/provider-api'
import type { ProviderSelfTestResult } from '@/lib/sdk/modules/provider'
import { getClient } from '@/services/agent-client'
import { useProviderStore } from '@/services/provider-store'
import { parsePositiveIdParam } from '@/utils/task-id'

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

export function ProviderEdit() {
  const id = parsePositiveIdParam(useParams<{ id: string }>().id)
  const navigate = useNavigate()
  const { updateProvider, removeProvider } = useProviderStore()
  const [detail, setDetail] = useState<ProviderDetailResponse | null>(null)
  const [name, setName] = useState('')
  const [apiKey, setApiKey] = useState('')
  const [anthropicUrl, setAnthropicUrl] = useState('')
  const [openaiUrl, setOpenaiUrl] = useState('')
  const [isSupportResponsesApi, setIsSupportResponsesApi] = useState(false)
  const [modelsText, setModelsText] = useState('')
  const [order, setOrder] = useState('')
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResults, setTestResults] = useState<ProviderSelfTestResult[]>([])
  const [error, setError] = useState('')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)

  useEffect(() => {
    if (!id) return setLoading(false)
    const client = getClient()
    if (!client) {
      setError('未连接 Server')
      return setLoading(false)
    }
    void client.modelProvider
      .get({ id })
      .then((provider) => {
        setDetail(provider)
        setName(provider.name)
        setApiKey(provider.apiKey)
        setAnthropicUrl(provider.anthropicUrl ?? '')
        setOpenaiUrl(provider.openaiUrl ?? '')
        setIsSupportResponsesApi(provider.isSupportResponsesApi)
        setModelsText(provider.models.map((model) => model.id).join('\n'))
        setOrder(provider.order === null ? '' : String(provider.order))
      })
      .catch((cause: unknown) => setError(cause instanceof Error ? cause.message : '加载失败'))
      .finally(() => setLoading(false))
  }, [id])

  async function handleSave() {
    if (!id) return
    if (!name.trim()) return setError('请输入名称')
    if (!apiKey.trim()) return setError('请输入 API Key')
    if (!anthropicUrl.trim() && !openaiUrl.trim()) return setError('请至少填写一个 API 地址')
    if (parseModels(modelsText).length === 0) return setError('请至少填写一个模型 ID')
    setSaving(true)
    setError('')
    try {
      await updateProvider(id, {
        name: name.trim(),
        apiKey: apiKey.trim(),
        anthropicUrl: anthropicUrl.trim() || null,
        openaiUrl: openaiUrl.trim() || null,
        isSupportResponsesApi: openaiUrl.trim() ? isSupportResponsesApi : false,
        models: parseModels(modelsText),
        order: order.trim() ? Number(order) : null,
      })
      toast.success('自配模型已更新')
      navigate(-1)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '更新失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleSelfTest() {
    if (!id) return
    setTesting(true)
    setError('')
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      const result = await client.modelProvider.selfTest({ id })
      setTestResults(result.results)
      result.results.every((item) => item.status !== 'failed')
        ? toast.success('模型自检通过')
        : toast.error('模型自检未全部通过')
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '自检失败')
    } finally {
      setTesting(false)
    }
  }

  async function handleDelete() {
    if (!id) return
    setDeleting(true)
    try {
      await removeProvider(id)
      toast.success('自配模型已删除')
      navigate('/models', { replace: true })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '删除失败')
      setDeleting(false)
    }
  }

  if (loading)
    return (
      <PageLayout>
        <PageHeader title="编辑自配模型" backButton />
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          加载中...
        </div>
      </PageLayout>
    )
  if (!id || (!detail && error))
    return (
      <PageLayout>
        <PageHeader title="编辑自配模型" backButton />
        <div className="flex flex-1 items-center justify-center px-6 text-center text-muted-foreground">
          {error || 'Provider ID 无效'}
        </div>
      </PageLayout>
    )

  return (
    <PageLayout>
      <PageHeader title={`编辑 ${detail?.name ?? '自配模型'}`} backButton />
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="名称" required>
            <Input value={name} onChange={(event) => setName(event.target.value)} />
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
              autoCapitalize="none"
            />
          </FormField>
          <FormField label="OpenAI 兼容 API 地址">
            <Input
              value={openaiUrl}
              onChange={(event) => setOpenaiUrl(event.target.value)}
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
              placeholder="每行一个具体模型 ID"
              autoCapitalize="none"
            />
            <p className="text-xs text-muted-foreground">上下文窗口可写在模型 ID 后，如 [1m]。</p>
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
        {testResults.length > 0 && (
          <div className="mb-3 space-y-2">
            {testResults.map((result) => (
              <div key={result.protocol} className="rounded-lg bg-muted px-3 py-2 text-sm">
                {result.protocol === 'anthropic' ? 'Anthropic' : 'OpenAI'}：
                {result.status === 'success'
                  ? '通过'
                  : result.status === 'skipped'
                    ? '未执行'
                    : '失败'}{' '}
                · {result.latencyMs}ms
              </div>
            ))}
          </div>
        )}
        <Button
          variant="ghost"
          size="lg"
          className="w-full"
          onClick={handleSelfTest}
          disabled={saving || deleting || testing}
        >
          {testing && <Loader2 size={16} className="mr-1.5 animate-spin" />}自检
        </Button>
        <Button
          size="lg"
          className="mt-2 w-full"
          onClick={handleSave}
          disabled={saving || deleting || testing}
        >
          {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}保存
        </Button>
        <Button
          variant="ghost"
          size="lg"
          className="mt-2 w-full text-destructive hover:text-destructive"
          onClick={() => setDeleteDialogOpen(true)}
          disabled={saving || deleting || testing}
        >
          <Trash2 size={16} className="mr-1.5" />
          删除自配模型
        </Button>
      </PageFooter>
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除</DialogTitle>
            <DialogDescription>
              确定要删除自配模型“{detail?.name}”吗？引用它的 Agent 会保留原配置，并显示为不可用。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)}>
              取消
            </Button>
            <Button
              className="bg-destructive hover:bg-destructive/90"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}
