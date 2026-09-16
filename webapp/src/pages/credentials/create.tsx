/**
 * CredentialForm — 创建/编辑凭证
 *
 * 表单页风格：Header（编辑态右上角「复制」）+ 表单区域 + 底部一行操作。
 * 归属代码库用 bottom sheet 选择；编辑模式 get 返回完整内容（envText + 文件 content），
 * 内容默认折叠隐藏，统一保存提交完整快照。
 *
 * 归属：每张凭证归属一个代码库；「任务启动时自动带上该凭证」开关只在该代码库生效。
 */

import { ChevronDown, Copy, Loader2, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { CredentialFilesEditor } from '@/components/credentials/credential-files-editor'
import { DeletionImpactList } from '@/components/deletion-impact-list'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { type PickerItem, PickerModal } from '@/components/picker-modal'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  FormField,
  Input,
  Switch,
  Textarea,
} from '@/components/ui'
import type { CredentialDetail } from '@/lib/sdk/modules/credential.js'
import { getClient } from '@/services/agent-client'
import { credentialImpact } from '@/services/deletion-impact'
import { useRepoStore } from '@/services/repo-store'
import { useTaskStore } from '@/services/task-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useCredentialFiles } from './use-credential-files'

const ENV_TEXT_MAX_BYTES = 100 * 1024

export function CredentialForm() {
  const { id: idParam, repoId: routeRepoIdParam } = useParams<{ id?: string; repoId?: string }>()
  const id = parsePositiveIdParam(idParam)
  const routeRepoId = parsePositiveIdParam(routeRepoIdParam)
  const isEdit = !!id
  const navigate = useNavigate()
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)
  const taskById = useTaskStore((state) => state.taskById)
  const refreshTaskLists = useTaskStore((state) => state.refreshTaskLists)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [instructions, setInstructions] = useState('')
  const [envText, setEnvText] = useState('')
  const [repoId, setRepoId] = useState<number | null>(routeRepoId ?? null)
  const [originalRepoId, setOriginalRepoId] = useState<number | null>(routeRepoId ?? null)
  const [autoMaterialize, setAutoMaterialize] = useState(false)
  const [saving, setSaving] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteSheetOpen, setDeleteSheetOpen] = useState(false)
  const [impactLoading, setImpactLoading] = useState(false)
  const [impactError, setImpactError] = useState('')
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const {
    files,
    setFiles,
    loadFromDetail,
    toSubmit,
    validate: validateFiles,
  } = useCredentialFiles()

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])

  // Load existing data for edit mode
  useEffect(() => {
    if (!isEdit || !id) return
    const client = getClient()
    if (!client) return
    setSaving(true)
    client.credential
      .get({ id })
      .then((ds: CredentialDetail) => {
        setName(ds.name)
        setDescription(ds.description || '')
        setInstructions(ds.instructions || '')
        setEnvText(ds.envText || '')
        setRepoId(ds.repoId)
        setOriginalRepoId(ds.repoId)
        setAutoMaterialize(ds.autoMaterialize)
        loadFromDetail(ds)
      })
      .catch((e: Error) => {
        setError(e.message || '加载凭证失败')
      })
      .finally(() => {
        setSaving(false)
      })
  }, [isEdit, id, loadFromDetail])

  const activeRepos = repos.filter((repo) => repo.deletedAt === null)
  const repoName = (ownerRepoId: number | null) => {
    if (ownerRepoId === null) return '未归属代码库'
    return activeRepos.find((repo) => repo.id === ownerRepoId)?.name ?? `代码库 #${ownerRepoId}`
  }

  function navigateAfterSave(savedRepoId: number | null) {
    if (savedRepoId !== originalRepoId && savedRepoId !== null) {
      navigate(`/repos/${savedRepoId}/credentials`, { replace: true })
      return
    }
    navigate(-1)
  }

  async function handleSave() {
    const client = getClient()
    if (!client) {
      setError('SDK client 未初始化')
      return
    }

    if (!name.trim()) {
      setError('名称不能为空')
      return
    }

    if (repoId === null) {
      setError('请选择归属代码库')
      return
    }

    if (new TextEncoder().encode(envText).length > ENV_TEXT_MAX_BYTES) {
      setError('环境变量超过 100 KiB 上限')
      return
    }

    const filesErr = validateFiles()
    if (filesErr) {
      setError(filesErr)
      return
    }

    setError('')
    setSaving(true)
    try {
      // 统一保存：提交完整表单状态，空字符串即清空（不传 undefined 以免"不修改"语义）
      const base = {
        name: name.trim(),
        description: description.trim(),
        instructions,
        envText: envText,
        autoMaterialize,
        files: toSubmit(),
        repoId,
      }
      let savedRepoId: number | null = repoId
      if (isEdit && id) {
        await client.credential.update({ id, ...base })
        toast.success('凭证已更新')
      } else {
        const created = await client.credential.create(base)
        savedRepoId = created.repoId
        toast.success('凭证已创建')
      }
      navigateAfterSave(savedRepoId)
    } catch (e) {
      setError(e instanceof Error ? e.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!id) return
    const client = getClient()
    if (!client) return

    setDeleting(true)
    try {
      await client.credential.delete({ id })
      toast.success('凭证已删除')
      navigate(originalRepoId !== null ? `/repos/${originalRepoId}/credentials` : '/repos', {
        replace: true,
      })
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
      setDeleting(false)
    }
  }

  async function openDeleteSheet() {
    setDeleteSheetOpen(true)
    setImpactLoading(true)
    setImpactError('')
    try {
      await Promise.all([
        fetchRepos({ throwOnError: true }),
        refreshTaskLists(undefined, { throwOnError: true }),
      ])
    } catch (cause) {
      setImpactError(cause instanceof Error ? cause.message : '影响范围加载失败')
    } finally {
      setImpactLoading(false)
    }
  }

  const canSave = !!name.trim() && !saving

  return (
    <PageLayout>
      <PageHeader
        title={isEdit ? `编辑 ${name || 'Credential'}` : '创建凭证'}
        backButton
        rightAction={
          isEdit && id ? (
            <button
              type="button"
              aria-label="复制到其他代码库"
              className="flex items-center gap-1 px-1 text-[15px] font-medium text-primary"
              onClick={() => navigate(`/credentials/${id}/copy`)}
            >
              <Copy size={16} />
              复制
            </button>
          ) : undefined
        }
      />

      {/* Form */}
      <div className="flex-1 overflow-auto">
        <p className="px-4 pt-3 text-xs text-muted-foreground">
          凭证用于 AI 在任务中访问外部系统。
        </p>
        <div className="mt-2 divide-y divide-border">
          {isEdit && id !== undefined && (
            <FormField label="ID">
              <Input value={String(id)} readOnly className="bg-muted/30 font-mono" />
            </FormField>
          )}
          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="GitHub Issues"
              autoComplete="off"
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground mt-1">凭证显示名称</p>
          </FormField>

          <FormField label="归属代码库" required>
            <button
              type="button"
              onClick={() => setRepoPickerOpen(true)}
              disabled={saving}
              className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-[15px] leading-[22px] disabled:opacity-50"
            >
              <span className={repoId === null ? 'text-muted-foreground' : 'text-foreground'}>
                {repoId === null ? '请选择代码库' : repoName(repoId)}
              </span>
              <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
            </button>
            <p className="text-xs text-muted-foreground mt-1">
              这张凭证归属的代码库；点按后用底部选择器选择。
            </p>
          </FormField>

          <FormField label="任务启动时自动带上该凭证">
            <div className="flex items-center gap-3">
              <Switch
                checked={autoMaterialize}
                onCheckedChange={setAutoMaterialize}
                disabled={saving}
              />
              <span className="text-sm text-muted-foreground">
                开启后，归属代码库的任务启动时会自动带上该凭证。
              </span>
            </div>
          </FormField>

          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="简短描述"
              autoComplete="off"
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground mt-1">可选</p>
          </FormField>

          <FormField label="访问说明">
            <Textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="此系统的访问方式，如网址、账号、使用方法"
              autoHeight
              rows={4}
              className="min-h-[80px] max-h-40 resize-none text-[15px] leading-[22px] w-full border border-border rounded-lg px-3 py-2.5"
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground mt-1">
              告诉 AI 如何访问和使用此系统，支持 Markdown。
            </p>
          </FormField>

          <FormField label="环境变量">
            <Textarea
              value={envText}
              onChange={(e) => setEnvText(e.target.value)}
              placeholder={
                'MYSQL_HOST=192.0.2.10\nMYSQL_USER=admin\nMYSQL_PASSWORD=your_password\nMYSQL_DATABASE=erp'
              }
              autoHeight
              rows={4}
              className="min-h-[80px] max-h-40 resize-none text-[15px] leading-[22px] w-full border border-border rounded-lg px-3 py-2.5 font-mono text-sm"
              disabled={saving}
            />
            <p className="text-xs text-muted-foreground mt-1">
              每行一项，写成 名称=内容，可含地址、账号、密码、API Key 等（最大 100 KiB）。
            </p>
          </FormField>

          <FormField label="凭证文件">
            <CredentialFilesEditor files={files} onChange={setFiles} />
            <p className="text-xs text-muted-foreground mt-2">
              单文件最大 100 KiB，最多 32 个文件。文本可直接编辑；Base64 表示二进制文件的原始字节。
              文件会随凭证一起保存；内容默认隐藏，点眼睛查看。
            </p>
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
        {isEdit ? (
          <div className="grid grid-cols-2 gap-2">
            <Button
              variant="outline"
              size="lg"
              className="w-full border-destructive/30 text-destructive"
              onClick={() => void openDeleteSheet()}
              disabled={saving || deleting}
            >
              {deleting ? (
                <Loader2 size={16} className="animate-spin mr-1.5" />
              ) : (
                <Trash2 size={16} className="mr-1.5" />
              )}
              删除凭证
            </Button>
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              onClick={handleSave}
              disabled={!canSave}
            >
              {saving && <Loader2 size={16} className="animate-spin mr-1.5" />}
              保存
            </Button>
          </div>
        ) : (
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
        )}
      </PageFooter>

      <PickerModal
        visible={repoPickerOpen}
        title="选择代码库"
        items={activeRepos.map((repo) => ({ id: repo.id, label: repo.name }) satisfies PickerItem)}
        selectedId={repoId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setRepoId(item.id)
        }}
        onClose={() => setRepoPickerOpen(false)}
      />

      <Drawer open={deleteSheetOpen} onOpenChange={setDeleteSheetOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>删除「{name || 'Credential'}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              删除后无法恢复，环境变量和凭证文件内容会被清空；现有引用会保留，并在下次使用时失败。
            </DrawerDescription>
          </DrawerHeader>
          <div className="px-4">
            <DeletionImpactList
              loading={impactLoading}
              error={impactError}
              sections={(() => {
                const impact = id
                  ? credentialImpact(id, originalRepoId, repos, Object.values(taskById))
                  : { owner: [], tasks: [] }
                return [
                  { title: '归属代码库', items: impact.owner },
                  { title: '直接引用此凭证的开放任务', items: impact.tasks },
                ]
              })()}
            />
          </div>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              onClick={handleDelete}
              disabled={deleting || impactLoading || Boolean(impactError)}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
