/**
 * CredentialForm — 创建凭证 / 凭证详情与编辑
 *
 * 编辑页是一个表单：归属 / 用于 / 内容都进表单，底部「保存」一次提交（credential/save，单事务）。
 * 有改动才可保存；未保存离开（返回 / 手势 / 路由）统一确认；删除独立确认。
 */
import { ChevronDown, Loader2, Plus, Trash2, X } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { CredentialFilesEditor } from '@/components/credentials/credential-files-editor'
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
  Textarea,
} from '@/components/ui'
import type { CredentialDetail } from '@/lib/sdk/modules/credential.js'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'
import { getClient } from '@/services/agent-client'
import { useRepoStore } from '@/services/repo-store'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useCredentialFiles } from './use-credential-files'

const ENV_TEXT_MAX_BYTES = 100 * 1024
const CONFLICT_MESSAGE = '该凭证已被其他终端修改，已刷新为最新；请确认后重新保存'

type Snapshot = {
  name: string
  description: string
  instructions: string
  envText: string
  repoId: number | null
  accessRepoIds: number[]
  filesKey: string
}

function sameIds(a: number[], b: number[]): boolean {
  return (
    a.length === b.length &&
    [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i])
  )
}

export function CredentialForm() {
  const { id: idParam } = useParams<{ id?: string }>()
  const [searchParams] = useSearchParams()
  const id = parsePositiveIdParam(idParam)
  const routeRepoId = parsePositiveIdParam(searchParams.get('repoId') ?? undefined)
  const isDetail = !!id
  const navigate = useNavigate()
  const repos = useRepoStore((state) => state.repos)
  const fetchRepos = useRepoStore((state) => state.fetchRepos)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [instructions, setInstructions] = useState('')
  const [envText, setEnvText] = useState('')
  const [scope, setScope] = useState<'personal' | 'repo'>(
    routeRepoId === undefined ? 'personal' : 'repo',
  )
  const [repoId, setRepoId] = useState<number | null>(routeRepoId ?? null)
  const [accessRepoIds, setAccessRepoIds] = useState<number[]>([])
  const [detail, setDetail] = useState<CredentialDetail | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const [repoPickerMode, setRepoPickerMode] = useState<'owner' | 'share'>('owner')
  const [showEnv, setShowEnv] = useState(false)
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

  function applyDetail(data: CredentialDetail) {
    setDetail(data)
    setName(data.name)
    setDescription(data.description || '')
    setInstructions(data.instructions || '')
    setEnvText(data.envText || '')
    setRepoId(data.ownerRepoId)
    setScope(data.scope)
    const shares = (data.access ?? []).filter((row) => !row.isResponsible).map((row) => row.repoId)
    setAccessRepoIds(shares)
    loadFromDetail(data)
    setSnapshot({
      name: data.name,
      description: data.description || '',
      instructions: data.instructions || '',
      envText: data.envText || '',
      repoId: data.ownerRepoId,
      accessRepoIds: shares,
      filesKey: JSON.stringify(
        (data.files ?? []).map((f) => ({
          name: f.name,
          content: f.content,
          contentEncoding: f.contentEncoding,
        })),
      ),
    })
  }

  async function reloadDetail() {
    const client = getClient()
    if (!client || !id) return
    try {
      applyDetail(await client.credential.get({ id }))
    } catch {}
  }

  useEffect(() => {
    if (!isDetail || !id) return
    const client = getClient()
    if (!client) return
    setLoading(true)
    client.credential
      .get({ id })
      .then((data) => applyDetail(data))
      .catch((e: Error) => setError(e.message || '加载凭证失败'))
      .finally(() => setLoading(false))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDetail, id])

  const activeRepos = repos.filter((repo) => repo.deletedAt === null)
  const manageableRepos = activeRepos.filter((repo) => repo.canManage)
  const repoName = (value: number | null) => {
    if (value === null) return ''
    return activeRepos.find((repo) => repo.id === value)?.name ?? '代码库 #' + String(value)
  }
  const backToList = () => navigate('/credentials', { replace: true })

  const filesKey = JSON.stringify(toSubmit())
  const dirty =
    isDetail &&
    snapshot !== null &&
    (name !== snapshot.name ||
      description !== snapshot.description ||
      instructions !== snapshot.instructions ||
      envText !== snapshot.envText ||
      repoId !== snapshot.repoId ||
      !sameIds(accessRepoIds, snapshot.accessRepoIds) ||
      filesKey !== snapshot.filesKey)

  const { confirmOpen, confirmLeave, cancelLeave, requestLeave } = useUnsavedChanges(
    isDetail && dirty,
    () => navigate(-1),
  )

  function validateForm(): string {
    if (!name.trim()) return '名称不能为空'
    if (!isDetail && scope === 'repo' && repoId === null) return '请选择归属代码库'
    if (new TextEncoder().encode(envText).length > ENV_TEXT_MAX_BYTES)
      return '环境变量超过 100 KiB 上限'
    return validateFiles() ?? ''
  }

  async function handleSave() {
    const client = getClient()
    if (!client) return
    const problem = validateForm()
    if (problem) {
      setError(problem)
      return
    }
    setError('')
    setSaving(true)
    try {
      if (isDetail && id && detail) {
        const payload: Parameters<typeof client.credential.save>[0] = {
          id,
          name: name.trim(),
          description: description.trim(),
          instructions,
          envText,
          files: toSubmit(),
          expectedUpdatedAt: detail.updatedAt,
        }
        if (snapshot && repoId !== snapshot.repoId) payload.ownerRepoId = repoId
        if (snapshot && !sameIds(accessRepoIds, snapshot.accessRepoIds))
          payload.accessRepoIds = accessRepoIds
        const saved = await client.credential.save(payload)
        applyDetail(saved)
        toast.success('已保存')
        return
      }
      const base = {
        name: name.trim(),
        description: description.trim(),
        instructions,
        envText,
        files: toSubmit(),
      }
      if (scope === 'repo' && repoId !== null) {
        await client.credential.create({ ...base, repoId })
      } else {
        await client.credential.create(base)
      }
      toast.success('凭证已创建')
      backToList()
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ObjectModified') {
        setError(CONFLICT_MESSAGE)
        await reloadDetail()
      } else {
        setError(e instanceof Error ? e.message : '保存失败')
      }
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
      backToList()
    } catch (e) {
      setError(e instanceof Error ? e.message : '删除失败')
      setDeleting(false)
    }
  }

  function selectOwner(target: number) {
    if (!isDetail) {
      setRepoId(target)
      return
    }
    const previous = repoId
    if (previous === target) return
    setAccessRepoIds((prev) => {
      const next = prev.filter((value) => value !== target)
      if (previous !== null) next.push(previous)
      return [...new Set(next)]
    })
    setRepoId(target)
  }

  const editable = !isDetail || detail?.canManage === true
  const frozen = detail?.frozen === true
  const canSave = isDetail
    ? dirty && !saving && !!name.trim() && editable && !frozen
    : !!name.trim() && !saving && (scope === 'personal' || repoId !== null)

  if (loading) {
    return (
      <PageLayout>
        <PageHeader title="凭证" backButton />
        <div className="flex flex-1 items-center justify-center text-muted-foreground">
          <Loader2 size={20} className="animate-spin" />
        </div>
      </PageLayout>
    )
  }

  return (
    <PageLayout>
      <PageHeader
        title={isDetail ? name || '凭证' : '新建凭证'}
        backButton
        beforeBack={async () => {
          void requestLeave()
          return false
        }}
      />

      <div className="flex-1 overflow-auto">
        {frozen && (
          <div className="mx-4 mt-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
            该凭证已冻结，暂不可用；请联系管理员更换归属或删除。
          </div>
        )}
        <div className="mt-2 divide-y divide-border">
          {isDetail && detail && (
            <FormField label="归属">
              <div className="flex items-center justify-between gap-2">
                <span className="text-[15px] text-foreground">
                  {repoId === null ? '个人 · 我' : '代码库 · ' + repoName(repoId)}
                </span>
                {editable &&
                  !frozen &&
                  (manageableRepos.length > 0 ? (
                    <button
                      type="button"
                      className="text-[13px] font-medium text-primary disabled:opacity-50"
                      disabled={saving}
                      onClick={() => {
                        setRepoPickerMode('owner')
                        setRepoPickerOpen(true)
                      }}
                    >
                      更换归属
                    </button>
                  ) : (
                    <span className="text-[13px] text-muted-foreground">暂无可管理的代码库</span>
                  ))}
              </div>
            </FormField>
          )}
          {!isDetail && (
            <FormField label="归属">
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={scope === 'personal' ? 'primary' : 'outline'}
                  onClick={() => setScope('personal')}
                  disabled={saving}
                >
                  仅自己
                </Button>
                <Button
                  type="button"
                  variant={scope === 'repo' ? 'primary' : 'outline'}
                  onClick={() => setScope('repo')}
                  disabled={saving}
                >
                  代码库
                </Button>
              </div>
            </FormField>
          )}
          {!isDetail && scope === 'repo' && (
            <FormField label="代码库" required>
              {manageableRepos.length > 0 ? (
                <button
                  type="button"
                  onClick={() => {
                    setRepoPickerMode('owner')
                    setRepoPickerOpen(true)
                  }}
                  disabled={saving}
                  className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-[15px] leading-[22px] disabled:opacity-50"
                >
                  <span className={repoId === null ? 'text-muted-foreground' : 'text-foreground'}>
                    {repoId === null ? '请选择代码库' : repoName(repoId)}
                  </span>
                  <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
                </button>
              ) : (
                <p className="text-sm text-muted-foreground">暂无可管理的代码库</p>
              )}
            </FormField>
          )}
          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 阿里云 OSS"
              autoComplete="off"
              disabled={saving || !editable}
            />
          </FormField>
          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选"
              autoComplete="off"
              disabled={saving || !editable}
            />
          </FormField>
          <FormField label="访问说明">
            <Textarea
              value={instructions}
              onChange={(e) => setInstructions(e.target.value)}
              placeholder="告诉智能体如何访问和使用"
              autoHeight
              rows={4}
              className="min-h-[80px] max-h-40 resize-none text-[15px] leading-[22px] w-full border border-border rounded-lg px-3 py-2.5"
              disabled={saving || !editable}
            />
          </FormField>
          <FormField label="环境变量">
            {envText.trim() !== '' && !showEnv ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                <span className="font-mono text-sm text-muted-foreground">••••••••</span>
                <button
                  type="button"
                  className="text-[13px] font-medium text-primary"
                  onClick={() => setShowEnv(true)}
                >
                  显示
                </button>
              </div>
            ) : (
              <div className="space-y-2">
                <Textarea
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                  placeholder={
                    'MYSQL_HOST=192.0.2.10\nMYSQL_USER=admin\nMYSQL_PASSWORD=your_password'
                  }
                  autoHeight
                  rows={4}
                  className="min-h-[80px] max-h-40 resize-none text-[15px] leading-[22px] w-full border border-border rounded-lg px-3 py-2.5 font-mono text-sm"
                  disabled={saving || !editable}
                />
                {envText.trim() !== '' && (
                  <button
                    type="button"
                    className="text-[13px] font-medium text-primary"
                    onClick={() => setShowEnv(false)}
                  >
                    隐藏
                  </button>
                )}
              </div>
            )}
          </FormField>
          <FormField label="凭证文件">
            <CredentialFilesEditor files={files} onChange={setFiles} />
          </FormField>
        </div>

        {isDetail && detail && repoId !== null && (
          <div className="mt-4 border-t border-border">
            <div className="flex items-center justify-between px-4 pb-1 pt-4">
              <span className="text-xs font-medium text-muted-foreground">用于</span>
              {editable && !frozen && (
                <button
                  type="button"
                  className="flex items-center gap-1 text-[13px] font-medium text-primary disabled:opacity-50"
                  disabled={saving}
                  onClick={() => {
                    setRepoPickerMode('share')
                    setRepoPickerOpen(true)
                  }}
                >
                  <Plus size={14} /> 添加代码库
                </button>
              )}
            </div>
            <div className="flex items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1 truncate text-[15px] text-foreground">
                {repoName(repoId)}
                <span className="ml-2 text-xs text-muted-foreground">负责</span>
              </div>
            </div>
            {accessRepoIds.map((sharedId) => (
              <div key={sharedId} className="flex items-center gap-3 px-4 py-3">
                <div className="min-w-0 flex-1 truncate text-[15px] text-foreground">
                  {repoName(sharedId)}
                </div>
                {editable && !frozen && (
                  <button
                    type="button"
                    aria-label="移除共享"
                    className="shrink-0 text-muted-foreground disabled:opacity-50"
                    disabled={saving}
                    onClick={() => setAccessRepoIds((prev) => prev.filter((v) => v !== sharedId))}
                  >
                    <X size={16} />
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <PageFooter>
        {error && (
          <div className="flex items-start gap-2 px-3 py-2.5 rounded-lg bg-destructive/10 text-destructive text-sm mb-3">
            <span className="shrink-0 mt-0.5">⚠</span>
            <span>{error}</span>
          </div>
        )}
        {isDetail ? (
          detail?.canManage ? (
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant="outline"
                size="lg"
                className="w-full border-destructive/30 text-destructive"
                onClick={() => setDeleteOpen(true)}
                disabled={saving || deleting}
              >
                {deleting ? (
                  <Loader2 size={16} className="animate-spin mr-1.5" />
                ) : (
                  <Trash2 size={16} className="mr-1.5" />
                )}
                删除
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
            <p className="py-3 text-center text-xs text-muted-foreground">你没有管理该凭证的权限</p>
          )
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
        title={repoPickerMode === 'owner' ? '选择归属代码库' : '添加可用代码库'}
        items={manageableRepos
          .filter((repo) => {
            if (repoPickerMode === 'share')
              return repo.id !== repoId && !accessRepoIds.includes(repo.id)
            return true
          })
          .map((repo) => ({ id: repo.id, label: repo.name }) satisfies PickerItem)}
        selectedId={repoPickerMode === 'owner' ? repoId : null}
        onSelect={(item) => {
          if (typeof item.id !== 'number') return
          if (repoPickerMode === 'owner') selectOwner(item.id)
          else setAccessRepoIds((prev) => [...new Set([...prev, item.id as number])])
        }}
        onClose={() => setRepoPickerOpen(false)}
      />

      <Drawer
        open={confirmOpen}
        onOpenChange={(open) => {
          if (!open) cancelLeave()
        }}
      >
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>有未保存的改动，确定离开吗？</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              离开后本次修改不会保存。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button variant="destructive" size="lg" onClick={confirmLeave}>
              离开
            </Button>
            <Button variant="outline" size="lg" onClick={cancelLeave}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={deleteOpen} onOpenChange={setDeleteOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>删除「{name || '凭证'}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              删除后无法恢复；用到它的任务下次运行会拿不到。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button variant="destructive" size="lg" onClick={handleDelete} disabled={deleting}>
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
