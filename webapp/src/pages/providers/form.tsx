/**
 * ProviderForm — 自配模型创建/编辑共用页面
 *
 * /models/create 与 /models/:id/edit 渲染同一组件：无 id = 创建，有 id = 编辑。
 */
import { Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type { ProviderDetailResponse } from '@/lib/schemas/provider-api'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client'
import { useAgentStore } from '@/services/agent-store'
import { agentsAffectedByProvider, agentsAffectedByRemovedModels } from '@/services/deletion-impact'
import { useProviderStore } from '@/services/provider-store'
import { parsePositiveIdParam } from '@/utils/task-id'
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
  geminiUrl: '',
  isSupportResponsesApi: false,
  modelsText: '',
  order: '',
}

/** 表单快照：只包含用户可编辑的字段，用于判断是否有未保存修改。 */
function formSnapshot(values: ProviderFormValues): string {
  return JSON.stringify({
    name: values.name.trim(),
    anthropicUrl: values.anthropicUrl.trim(),
    openaiUrl: values.openaiUrl.trim(),
    geminiUrl: values.geminiUrl.trim(),
    isSupportResponsesApi: values.isSupportResponsesApi,
    modelsText: values.modelsText.trim(),
    order: values.order.trim(),
  })
}

function formValues(provider: ProviderDetailResponse): ProviderFormValues {
  return {
    name: provider.name,
    // get 不回 apiKey；未主动查看/更换时不提交
    apiKey: '',
    anthropicUrl: provider.anthropicUrl ?? '',
    openaiUrl: provider.openaiUrl ?? '',
    geminiUrl: provider.geminiUrl ?? '',
    isSupportResponsesApi: provider.isSupportResponsesApi,
    modelsText: provider.models.map((model) => model.id).join('\n'),
    order: provider.order === null ? '' : String(provider.order),
  }
}

export function ProviderForm() {
  const id = parsePositiveIdParam(useParams<{ id: string }>().id)
  const isEdit = id !== undefined
  const navigate = useNavigate()
  const myUserId = useOptionalAppRuntime()?.user?.id
  const { addProvider, updateProvider, removeProvider, providers } = useProviderStore()
  const agents = useAgentStore((state) => state.agents)
  const fetchAgents = useAgentStore((state) => state.fetchAgents)
  const [detail, setDetail] = useState<ProviderDetailResponse | null>(null)
  const [form, setForm] = useState(EMPTY_FORM)
  const [loading, setLoading] = useState(isEdit)
  const [saving, setSaving] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [apiKeyRevealed, setApiKeyRevealed] = useState(false)
  const [replaceApiKey, setReplaceApiKey] = useState(false)
  const [apiKeyTouched, setApiKeyTouched] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [testOpen, setTestOpen] = useState(false)
  const [leaveConfirmOpen, setLeaveConfirmOpen] = useState(false)
  const [saveImpactOpen, setSaveImpactOpen] = useState(false)
  const [saveImpactLoading, setSaveImpactLoading] = useState(false)
  const [saveImpactAgents, setSaveImpactAgents] = useState<
    Array<{ id: number; name: string; note?: string }>
  >([])

  useEffect(() => {
    if (!isEdit) {
      setLoading(false)
      return
    }
    const client = getClient()
    if (!client) {
      setError('未连接服务器')
      return setLoading(false)
    }
    void client.modelProvider
      .get({ id: id as number })
      .then((provider) => {
        setDetail(provider)
        setForm(formValues(provider))
        setApiKeyRevealed(false)
        setReplaceApiKey(false)
        setApiKeyTouched(false)
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setLoading(false))
  }, [isEdit, id])

  const models = parseProviderModels(form.modelsText)
  const normalizedName = form.name.trim()
  const initialForm = isEdit ? (detail ? formValues(detail) : null) : EMPTY_FORM
  const dirty =
    (initialForm !== null && formSnapshot(form) !== formSnapshot(initialForm)) ||
    apiKeyTouched ||
    replaceApiKey
  // 同名只在同一 owner 内判定：超管会同时看到多个 owner 的同名模型。
  const formOwnerUserId = isEdit ? detail?.ownerUserId : myUserId
  const nameDuplicate = providers.some(
    (provider) =>
      provider.name.toLocaleLowerCase() === normalizedName.toLocaleLowerCase() &&
      provider.id !== id &&
      (provider.ownerUserId ?? myUserId) === (formOwnerUserId ?? myUserId),
  )

  /** 唯一明文入口：主动「查看」时取回库存密钥。 */
  async function revealApiKey() {
    if (!id) return
    const client = getClient()
    if (!client) return
    setRevealing(true)
    setError('')
    try {
      const revealed = await client.modelProvider.reveal({ id })
      setForm((current) => ({ ...current, apiKey: revealed.apiKey }))
      setApiKeyRevealed(true)
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setRevealing(false)
    }
  }

  async function performSave() {
    setSaving(true)
    setError('')
    try {
      if (isEdit && id) {
        const updates: Parameters<typeof updateProvider>[1] = {
          name: normalizedName,
          anthropicUrl: form.anthropicUrl.trim() || null,
          openaiUrl: form.openaiUrl.trim() || null,
          geminiUrl: form.geminiUrl.trim() || null,
          isSupportResponsesApi: form.openaiUrl.trim() ? form.isSupportResponsesApi : false,
          models,
          order: form.order.trim() ? Number(form.order) : null,
        }
        // 未查看、未更换密钥 → 省略，不逼用户重填
        if (replaceApiKey || apiKeyTouched) updates.apiKey = form.apiKey.trim()
        const provider = await updateProvider(id, updates)
        setDetail(provider)
        setForm(formValues(provider))
        setApiKeyRevealed(false)
        setReplaceApiKey(false)
        setApiKeyTouched(false)
        toast.success('保存成功')
      } else {
        const provider = await addProvider({
          name: normalizedName,
          apiKey: form.apiKey.trim(),
          anthropicUrl: form.anthropicUrl.trim() || null,
          openaiUrl: form.openaiUrl.trim() || null,
          geminiUrl: form.geminiUrl.trim() || null,
          isSupportResponsesApi: form.openaiUrl.trim() ? form.isSupportResponsesApi : false,
          models,
          order: form.order.trim() ? Number(form.order) : null,
        })
        toast.success('自配模型已创建')
        // 创建后切到新模型的编辑页（同一组件），不跳列表
        navigate(`/models/${provider.id}/edit`, { replace: true })
      }
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setSaving(false)
    }
  }

  async function handleSave() {
    if (!normalizedName) return setError('请输入名称')
    if (nameDuplicate) return setError('该名称已存在')
    if (!isEdit || replaceApiKey || apiKeyTouched) {
      if (!form.apiKey.trim()) return setError('请输入 API Key')
    }
    if (!form.anthropicUrl.trim() && !form.openaiUrl.trim() && !form.geminiUrl.trim())
      return setError('请至少填写一个 API 地址')
    if (models.length === 0) return setError('请至少填写一个模型 ID')

    // 编辑时：保存会移除的模型先查引用影响
    if (isEdit && id) {
      const removedModelIds = (detail?.models ?? [])
        .map((model) => model.id)
        .filter((modelId) => !models.some((model) => model.id === modelId))
      if (removedModelIds.length > 0) {
        setSaveImpactLoading(true)
        setError('')
        try {
          await fetchAgents({ throwOnError: true })
        } catch (cause) {
          setError(errorText(cause))
          return
        } finally {
          setSaveImpactLoading(false)
        }
        const affected = agentsAffectedByRemovedModels(
          id,
          removedModelIds,
          useAgentStore.getState().agents,
        )
        if (affected.length > 0) {
          setSaveImpactAgents(affected)
          setSaveImpactOpen(true)
          return
        }
      }
    }
    await performSave()
  }

  async function handleDelete() {
    if (!id) return
    setDeleting(true)
    try {
      await removeProvider(id)
      toast.success('自配模型已删除')
      navigate('/models', { replace: true })
    } catch (cause) {
      setError(errorText(cause))
    } finally {
      setDeleting(false)
    }
  }

  function handleOpenComputers() {
    if (dirty) {
      setLeaveConfirmOpen(true)
      return
    }
    navigate('/computers')
  }

  async function openDeleteSheet() {
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await fetchAgents({ throwOnError: true })
    } catch (cause) {
      setImpactError(errorText(cause))
    } finally {
      setImpactLoading(false)
    }
  }

  if (loading)
    return (
      <PageLayout>
        <PageHeader title="编辑模型" backButton />
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          加载中...
        </div>
      </PageLayout>
    )
  if (isEdit && !detail && error)
    return (
      <PageLayout>
        <PageHeader title="编辑模型" backButton />
        <div className="flex flex-1 items-center justify-center px-6 text-center text-muted-foreground">
          {error || '模型配置 ID 无效'}
        </div>
      </PageLayout>
    )

  return (
    <PageLayout>
      <PageHeader title={isEdit ? `编辑 ${detail?.name ?? '模型'}` : '创建模型'} backButton />
      <div className="flex-1 overflow-auto">
        <ProviderFormFields
          values={form}
          onChange={(key, value) => {
            if (key === 'apiKey') setApiKeyTouched(true)
            setForm((current) => ({ ...current, [key]: value }))
          }}
          nameError={nameDuplicate ? '该名称已存在' : undefined}
          secret={
            isEdit
              ? {
                  hasApiKey: detail?.hasApiKey ?? false,
                  revealed: apiKeyRevealed || replaceApiKey,
                  revealing,
                  onReveal: () => void revealApiKey(),
                  onReplace: () => {
                    setReplaceApiKey(true)
                    setApiKeyTouched(true)
                    setForm((current) => ({ ...current, apiKey: '' }))
                  },
                }
              : undefined
          }
        />
      </div>
      <PageFooter>
        {error && (
          <div className="mb-3 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
            {error}
          </div>
        )}
        <div className="flex items-center gap-2">
          {isEdit && (
            <Button
              variant="outline"
              size="lg"
              className="border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive"
              onClick={() => void openDeleteSheet()}
              disabled={saving || deleting}
            >
              删除
            </Button>
          )}
          <div className="flex-1" />
          <Button
            variant="outline"
            size="lg"
            onClick={() => setTestOpen(true)}
            disabled={saving || deleting}
          >
            自检
          </Button>
          <Button
            size="lg"
            onClick={handleSave}
            disabled={saving || deleting || saveImpactLoading || !normalizedName || nameDuplicate}
          >
            {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
            {isEdit ? '保存' : '创建'}
          </Button>
        </div>
      </PageFooter>
      <ProviderSelfTestSheet
        open={testOpen}
        onOpenChange={setTestOpen}
        config={{
          // 未查看、未改密钥 → 用库存密钥自测，密钥不出服务端
          ...(isEdit && !replaceApiKey && !apiKeyTouched
            ? { providerId: id as number }
            : { apiKey: form.apiKey.trim() }),
          anthropicUrl: form.anthropicUrl.trim() || null,
          openaiUrl: form.openaiUrl.trim() || null,
          geminiUrl: form.geminiUrl.trim() || null,
          isSupportResponsesApi: form.isSupportResponsesApi,
        }}
        modelIds={models.map((model) => model.id)}
        onOpenComputers={handleOpenComputers}
      />
      <Modal
        open={leaveConfirmOpen}
        onOpenChange={setLeaveConfirmOpen}
        variant="confirm"
        title="离开当前页面？"
        description="当前修改尚未保存，离开后会丢失。"
        footer={
          <>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => {
                setLeaveConfirmOpen(false)
                navigate('/computers')
              }}
            >
              仍然离开
            </Button>
            <Button variant="outline" size="lg" onClick={() => setLeaveConfirmOpen(false)}>
              取消
            </Button>
          </>
        }
      />
      {isEdit && (
        <Modal
          open={deleteSheetOpen}
          onOpenChange={setDeleteSheetOpen}
          variant="confirm"
          busy={deleting}
          title={`删除「${detail?.name}」`}
          description="删除后，此模型配置不再显示，API Key 会被清空；引用它的智能体会保留原配置，并在下次启动时失败。"
          bodyClassName="px-0 pb-0"
          footer={
            <>
              <Button
                variant="destructive"
                size="lg"
                onClick={handleDelete}
                disabled={deleting || impactLoading || Boolean(impactError)}
              >
                {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                {deleting ? '删除中…' : '删除'}
              </Button>
              <Button variant="outline" size="lg" onClick={() => setDeleteSheetOpen(false)}>
                取消
              </Button>
            </>
          }
        >
          <DeletionImpactList
            loading={impactLoading}
            error={impactError}
            sections={[
              {
                title: '引用此模型的智能体',
                items: id ? agentsAffectedByProvider(id, agents) : [],
              },
            ]}
          />
        </Modal>
      )}
      <Modal
        open={saveImpactOpen}
        onOpenChange={setSaveImpactOpen}
        variant="confirm"
        busy={saving}
        title={`保存模型配置「${detail?.name ?? ''}」`}
        description="保存后以下智能体的模型配置会失效（显示配置不可用），需要重新选择模型。"
        bodyClassName="px-0 py-0"
        footer={
          <>
            <Button
              variant="primary"
              size="lg"
              onClick={() => {
                setSaveImpactOpen(false)
                void performSave()
              }}
              disabled={saving}
            >
              {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              确认保存
            </Button>
            <Button
              variant="outline"
              size="lg"
              disabled={saving}
              onClick={() => setSaveImpactOpen(false)}
            >
              取消
            </Button>
          </>
        }
      >
        <div className="px-6 pt-4 pb-6">
          <DeletionImpactList
            loading={false}
            error=""
            sections={[{ title: '引用被移除模型的智能体', items: saveImpactAgents }]}
          />
        </div>
      </Modal>
    </PageLayout>
  )
}
