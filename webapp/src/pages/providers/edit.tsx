/**
 * Provider Edit Page — 编辑模型配置
 *
 * 表单页风格：Header + 表单区域 + 底部保存按钮 + 删除按钮。
 * ID 只读 + env key-value 编辑器（预设 key + 已有 env + 自定义） + 删除确认 Dialog。
 */

import { Copy, Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { EnvKvEditor, filterEmpty } from '@/components/env-kv-editor'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  FormField,
  Input,
} from '@/components/ui'
import type { ProviderSelfTestResult } from '@/lib/sdk/modules/provider'
import { getClient } from '@/services/agent-client'
import { useComputerStore } from '@/services/computer-store'
import { PROVIDER_PRESET_GROUPS, PROVIDER_PRESET_KEYS } from '@/services/model-presets'
import { useProviderStore } from '@/services/provider-store'

export function ProviderEdit() {
  const { id } = useParams<{ id: string }>()
  const navigate = useNavigate()
  const { providers, updateProvider, removeProvider, fetchProviders } = useProviderStore()
  const computers = useComputerStore((state) => state.computers)
  const fetchComputers = useComputerStore((state) => state.fetchComputers)

  const [computerId, setComputerId] = useState('')
  const [computerPickerOpen, setComputerPickerOpen] = useState(false)
  const [env, setEnv] = useState<Record<string, string>>({})
  const [order, setOrder] = useState<string>('')
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResults, setTestResults] = useState<ProviderSelfTestResult[]>([])
  const [error, setError] = useState('')
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false)

  const provider = providers.find((p) => p.id === id)

  useEffect(() => {
    if (computers.length === 0) void fetchComputers()
  }, [computers.length, fetchComputers])

  useEffect(() => {
    if (providers.length === 0) {
      fetchProviders()
    }
  }, [providers.length, fetchProviders])

  useEffect(() => {
    if (provider) {
      // 合并：已有 env ∪ 预设 key（确保预设 key 始终显示）
      const merged = { ...provider.env }
      for (const preset of PROVIDER_PRESET_KEYS) {
        if (!(preset.key in merged)) {
          merged[preset.key] = ''
        }
      }
      setEnv(merged)
      setOrder(provider.order != null ? String(provider.order) : '')
    }
  }, [provider])

  if (!id) {
    return (
      <PageLayout>
        <PageHeader title="编辑模型" backButton />
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          Provider ID 无效
        </div>
      </PageLayout>
    )
  }

  if (!provider && providers.length > 0) {
    return (
      <PageLayout>
        <PageHeader title="编辑模型" backButton />
        <div className="flex-1 flex items-center justify-center text-muted-foreground">
          模型配置不存在
        </div>
      </PageLayout>
    )
  }

  async function handleSave() {
    if (!id) return
    setError('')
    setSaving(true)
    try {
      const orderValue = order.trim() ? Number(order) : null
      await updateProvider(id, filterEmpty(env), orderValue)
      toast.success('模型配置已更新')
      navigate(-1)
    } catch (e) {
      setError(e instanceof Error ? e.message : '更新失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleSelfTest() {
    setError('')
    setTesting(true)
    try {
      const client = getClient()
      if (!client) throw new Error('未连接 Server')
      if (!computerId) throw new Error('请选择电脑')
      const result = await client.modelProvider.selfTest({
        computer_id: computerId,
        env: filterEmpty(env),
      })
      setTestResults(result.results)
      if (result.results.every((item) => item.status === 'success')) {
        toast.success('模型自检通过')
      } else {
        toast.error('模型自检未全部通过')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : '自检失败')
    } finally {
      setTesting(false)
    }
  }

  async function handleDelete() {
    if (!id) return
    setDeleting(true)
    try {
      await removeProvider(id)
      toast.success('模型配置已删除')
      setDeleteDialogOpen(false)
      navigate('/models', { replace: true })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
      setDeleting(false)
    }
  }

  return (
    <PageLayout>
      <PageHeader
        title={`编辑 ${id}`}
        backButton
        rightAction={
          <Button variant="ghost" size="sm" onClick={() => navigate(`/models/create?from=${id}`)}>
            <Copy size={16} className="mr-1" />
            创建副本
          </Button>
        }
      />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <div className="mt-2 divide-y divide-border">
          <FormField label="ID">
            <div className="py-2.5 text-[17px] text-foreground">{id}</div>
            <p className="text-xs text-muted-foreground">Provider ID 不可修改</p>
          </FormField>

          <FormField label="排序">
            <Input
              type="number"
              step="1"
              value={order}
              onChange={(e) => setOrder(e.target.value)}
              placeholder="留空则按 ID 排序"
              disabled={saving || deleting || testing}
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
            disabled={saving || deleting || testing}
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
        {testResults.length > 0 && (
          <div className="mb-3 space-y-2">
            {testResults.map((result) => (
              <div key={result.protocol} className="rounded-lg bg-muted px-3 py-2 text-sm">
                <div className="font-medium">
                  {result.protocol === 'anthropic' ? 'Anthropic 协议' : 'OpenAI 协议'}：
                  {result.status === 'success'
                    ? '通过'
                    : result.status === 'skipped'
                      ? '未执行'
                      : '失败'}
                  {' · '}
                  {result.latency_ms}ms
                </div>
                <p className="mt-1 text-muted-foreground break-words">
                  {result.reply ?? result.error?.message}
                </p>
              </div>
            ))}
          </div>
        )}
        <Button
          variant="outline"
          size="lg"
          className="w-full mb-2 justify-between"
          onClick={() => setComputerPickerOpen(true)}
          disabled={saving || deleting || testing}
        >
          <span>
            {computers.find((computer) => computer.id === computerId)?.display_name ??
              '选择自检电脑'}
          </span>
          <span aria-hidden>›</span>
        </Button>
        <Button
          variant="ghost"
          size="lg"
          className="w-full"
          onClick={handleSelfTest}
          disabled={saving || deleting || testing}
        >
          {testing && <Loader2 size={16} className="animate-spin mr-1.5" />}
          自检
        </Button>
        <Button
          variant="primary"
          size="lg"
          className="w-full mt-2"
          onClick={handleSave}
          disabled={saving || deleting || testing}
        >
          {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
          保存
        </Button>
        <Button
          variant="ghost"
          size="lg"
          className="w-full mt-2 text-destructive hover:text-destructive"
          onClick={() => setDeleteDialogOpen(true)}
          disabled={saving || deleting || testing}
        >
          <Trash2 size={16} className="mr-1.5" />
          删除模型配置
        </Button>
      </PageFooter>

      <PickerModal
        visible={computerPickerOpen}
        title="选择自检电脑"
        items={computers.map(
          (computer): PickerItem => ({
            id: computer.id,
            label: computer.display_name,
            subtitle: computer.id,
          }),
        )}
        selectedId={computerId}
        onSelect={(item) => setComputerId(item.id)}
        onClose={() => setComputerPickerOpen(false)}
        emptyText="暂无电脑"
      />

      {/* Delete confirmation dialog */}
      <Dialog open={deleteDialogOpen} onOpenChange={setDeleteDialogOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>确认删除</DialogTitle>
            <DialogDescription>
              确定要删除模型配置 &quot;{id}&quot; 吗？引用此配置的 Agent 将无法正常工作。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setDeleteDialogOpen(false)} disabled={deleting}>
              取消
            </Button>
            <Button
              variant="primary"
              className="bg-destructive hover:bg-destructive/90"
              onClick={handleDelete}
              disabled={deleting}
            >
              {deleting && <Loader2 size={16} className="animate-spin mr-1.5" />}
              删除
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </PageLayout>
  )
}
