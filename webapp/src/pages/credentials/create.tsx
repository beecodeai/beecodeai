/**
 * CredentialForm — 创建凭证 / 凭证详情与编辑
 *
 * 编辑页是一个表单：归属 / 用于 / 内容都进表单，底部「保存」一次提交（credential/save，单事务）。
 * 秘密默认掩码：只有主动点「查看密钥」才调 credential/reveal；未查看且未修改的秘密字段保存时省略。
 * 有改动才可保存；未保存离开（返回 / 手势 / 路由）统一确认；删除独立确认。
 */
import { ChevronDown, Key, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams, useSearchParams } from 'react-router'
import { toast } from 'sonner'
import { CredentialFilesEditor } from '@/components/credentials/credential-files-editor'
import { PageFooter } from '@/components/page-footer'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { RepoCheckList } from '@/components/repo-check-list'
import { RepoPicker } from '@/components/repo-picker'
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
import { errorText } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk/errors'
import type { CredentialDetail, SaveCredentialParams } from '@/lib/sdk/modules/credential.js'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'
import { getClient } from '@/services/agent-client'
import { useCredentialStore } from '@/services/credential-store'
import { useRepoStore } from '@/services/repo-store'
import { buildFilesPayload } from '@/utils/credential-files'
import { parsePositiveIdParam } from '@/utils/task-id'
import { useCredentialFiles } from './use-credential-files'

const ENV_TEXT_MAX_BYTES = 100 * 1024
const CONFLICT_MESSAGE = '该凭证已被其他终端修改，已刷新为最新；请确认后重新保存'
const EMPTY_FILES_KEY = JSON.stringify(buildFilesPayload([]))

type Snapshot = {
  name: string
  description: string
  instructions: string
  repoId: number | null
  accessRepoIds: number[]
}

function sameIds(a: number[], b: number[]): boolean {
  return (
    a.length === b.length &&
    [...a].sort((x, y) => x - y).every((v, i) => v === [...b].sort((x, y) => x - y)[i])
  )
}

function sharesOf(detail: CredentialDetail): number[] {
  return (detail.access ?? []).filter((row) => !row.isResponsible).map((row) => row.repoId)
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
  const [scope, setScope] = useState<'personal' | 'repo' | 'task'>(
    routeRepoId === undefined ? 'personal' : 'repo',
  )
  const [repoId, setRepoId] = useState<number | null>(routeRepoId ?? null)
  const [accessRepoIds, setAccessRepoIds] = useState<number[]>([])
  const [detail, setDetail] = useState<CredentialDetail | null>(null)
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null)
  const [saving, setSaving] = useState(false)
  const [loading, setLoading] = useState(false)
  const [revealing, setRevealing] = useState(false)
  const [secretsRevealed, setSecretsRevealed] = useState(false)
  const [envBaseline, setEnvBaseline] = useState('')
  const [filesBaseline, setFilesBaseline] = useState(EMPTY_FILES_KEY)
  const [deleting, setDeleting] = useState(false)
  const [error, setError] = useState('')
  const [loadFailure, setLoadFailure] = useState<'notFound' | 'forbidden' | null>(null)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [repoPickerOpen, setRepoPickerOpen] = useState(false)
  const {
    files,
    setFiles,
    loadFromMetadata,
    loadRevealed,
    toSubmit,
    toSubmitOps,
    validate: validateFiles,
  } = useCredentialFiles()

  useEffect(() => {
    void fetchRepos()
  }, [fetchRepos])

  /** get 只回元数据：加载并回到「未查看」掩码态。 */
  const applyDetail = useCallback(
    (data: CredentialDetail) => {
      setDetail(data)
      setName(data.name)
      setDescription(data.description || '')
      setInstructions(data.instructions || '')
      setRepoId(data.ownerRepoId)
      setScope(data.scope)
      const shares = sharesOf(data)
      setAccessRepoIds(shares)
      setEnvText('')
      setEnvBaseline('')
      setSecretsRevealed(false)
      loadFromMetadata(data)
      setFilesBaseline(EMPTY_FILES_KEY)
      setSnapshot({
        name: data.name,
        description: data.description || '',
        instructions: data.instructions || '',
        repoId: data.ownerRepoId,
        accessRepoIds: shares,
      })
    },
    [loadFromMetadata],
  )

  /** 保存成功后元数据回填；已查看的秘密保留，并把 baseline 置为当前值。 */
  function applySaved(saved: CredentialDetail) {
    setDetail(saved)
    setName(saved.name)
    setDescription(saved.description || '')
    setInstructions(saved.instructions || '')
    setRepoId(saved.ownerRepoId)
    setScope(saved.scope)
    const shares = sharesOf(saved)
    setAccessRepoIds(shares)
    setSnapshot({
      name: saved.name,
      description: saved.description || '',
      instructions: saved.instructions || '',
      repoId: saved.ownerRepoId,
      accessRepoIds: shares,
    })
    if (secretsRevealed) {
      setEnvBaseline(envText)
      setFilesBaseline(JSON.stringify(toSubmit()))
    }
  }

  async function reloadDetail() {
    const client = getClient()
    if (!client || !id) return
    try {
      applyDetail(await client.credential.get({ id }))
    } catch {
      // 刷新详情失败时保留现有表单内容
    }
  }

  useEffect(() => {
    if (!isDetail || !id) return
    const client = getClient()
    if (!client) return
    setLoading(true)
    client.credential
      .get({ id })
      .then((data) => {
        setLoadFailure(null)
        applyDetail(data)
      })
      .catch((e: unknown) => {
        setError(errorText(e))
        if (isSdkError(e) && e.code === 'ObjectNotFound') setLoadFailure('notFound')
        else if (isSdkError(e) && e.code === 'PermissionDenied') setLoadFailure('forbidden')
      })
      .finally(() => setLoading(false))
  }, [isDetail, id, applyDetail])

  /** 唯一明文入口：主动「查看密钥」时才调 reveal，同时取回 envText 与文件正文。 */
  async function revealSecrets() {
    const client = getClient()
    if (!client || !id) return
    setRevealing(true)
    setError('')
    try {
      const revealed = await client.credential.reveal({ id })
      setEnvText(revealed.envText)
      setEnvBaseline(revealed.envText)
      setSecretsRevealed(true)
      loadRevealed(revealed.files)
      setFilesBaseline(JSON.stringify(buildFilesPayload(revealed.files)))
      setDetail((prev) => (prev ? { ...prev, updatedAt: revealed.updatedAt } : prev))
    } catch (e) {
      setError(errorText(e))
    } finally {
      setRevealing(false)
    }
  }

  const activeRepos = repos.filter((repo) => repo.deletedAt === null)
  const manageableRepos = activeRepos.filter((repo) => repo.canManage)
  const repoName = (value: number | null) => {
    if (value === null) return ''
    return activeRepos.find((repo) => repo.id === value)?.name ?? '代码库 #' + String(value)
  }
  const backToList = () => navigate('/credentials', { replace: true })

  const editable = !isDetail || detail?.canManage === true
  const frozen = detail?.frozen === true
  // 去掉 editable：可读不可管理的读者（如任务凭证）也要能点「查看密钥」reveal 文件正文。
  const fileexampleed = isDetail && (detail?.files.length ?? 0) > 0 && !secretsRevealed && !frozen

  const filesKey = JSON.stringify(toSubmit())
  const metadataDirty =
    isDetail &&
    snapshot !== null &&
    (name !== snapshot.name ||
      description !== snapshot.description ||
      instructions !== snapshot.instructions ||
      repoId !== snapshot.repoId ||
      !sameIds(accessRepoIds, snapshot.accessRepoIds))
  const envWritable = !isDetail || detail?.envConfigured !== true || secretsRevealed
  const envDirty = envWritable && isDetail && envText !== envBaseline
  const filesWritable = !isDetail || (detail?.files.length ?? 0) === 0 || secretsRevealed
  const filesDirty = filesWritable && isDetail && filesKey !== filesBaseline
  const dirty = isDetail && snapshot !== null && (metadataDirty || envDirty || filesDirty)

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
    if (!getClient()) return
    const problem = validateForm()
    if (problem) {
      setError(problem)
      return
    }
    setError('')
    setSaving(true)
    try {
      if (isDetail && id && detail) {
        const payload: SaveCredentialParams = {
          id,
          name: name.trim(),
          description: description.trim(),
          instructions,
          expectedUpdatedAt: detail.updatedAt,
        }
        if (snapshot && repoId !== snapshot.repoId) payload.ownerRepoId = repoId
        if (snapshot && !sameIds(accessRepoIds, snapshot.accessRepoIds))
          payload.accessRepoIds = accessRepoIds
        // 秘密字段：未查看且未修改 → 省略；清空 → null；改过 → 新值
        if (envWritable && envDirty) payload.envText = envText === '' ? null : envText
        if (filesWritable && filesDirty) {
          const ops = toSubmitOps()
          payload.upsertFiles = ops.upsertFiles
          payload.removeFiles = ops.removeFiles
        }
        applySaved(await useCredentialStore.getState().saveCredential(payload))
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
      const created =
        scope === 'repo' && repoId !== null
          ? await useCredentialStore.getState().createCredential({ ...base, repoId })
          : await useCredentialStore.getState().createCredential(base)
      toast.success('凭证已创建')
      navigate(`/credentials/${created.id}/detail`, { replace: true })
    } catch (e) {
      const code = (e as { code?: string }).code
      if (code === 'ObjectModified') {
        setError(CONFLICT_MESSAGE)
        await reloadDetail()
      } else {
        setError(errorText(e))
      }
    } finally {
      setSaving(false)
    }
  }

  async function handleDelete() {
    if (!id) return
    if (!getClient()) return
    setDeleting(true)
    try {
      await useCredentialStore.getState().deleteCredential(id)
      toast.success('凭证已删除')
      // 任务凭证不在凭证列表；删除后回到所属任务。
      if (detail?.scope === 'task' && detail.taskId) {
        navigate('/home/tasks/' + String(detail.taskId), { replace: true })
      } else {
        backToList()
      }
    } catch (e) {
      setError(errorText(e))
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

  const canSave = isDetail
    ? dirty && !saving && !!name.trim() && editable && !frozen
    : !!name.trim() && !saving && (scope === 'personal' || repoId !== null)

  if (isDetail && !loading && detail === null && loadFailure !== null) {
    return (
      <PageLayout>
        <PageHeader title="凭证" backButton />
        <div className="flex flex-1 flex-col items-center justify-center gap-4 px-6 text-muted-foreground">
          <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-muted">
            <Key size={32} />
          </div>
          <p className="text-sm">
            {loadFailure === 'notFound' ? '该凭证不存在或已被删除' : '你没有权限查看该凭证'}
          </p>
        </div>
        <PageFooter>
          <Button variant="outline" size="lg" className="w-full" onClick={backToList}>
            返回凭证列表
          </Button>
        </PageFooter>
      </PageLayout>
    )
  }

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
                  {detail.scope === 'task'
                    ? '任务 · ' + (detail.taskTitle ?? '')
                    : repoId === null
                      ? '个人 · 我'
                      : '代码库 · ' + repoName(repoId)}
                </span>
                {editable &&
                  !frozen &&
                  (manageableRepos.length > 0 ? (
                    <button
                      type="button"
                      className="text-[13px] font-medium text-primary disabled:opacity-50"
                      disabled={saving}
                      onClick={() => setRepoPickerOpen(true)}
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
                  onClick={() => setRepoPickerOpen(true)}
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
            {isDetail && detail?.envConfigured === true && !secretsRevealed ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                <span className="font-mono text-sm text-muted-foreground">••••••••</span>
                <button
                  type="button"
                  className="text-[13px] font-medium text-primary disabled:opacity-50"
                  disabled={revealing}
                  onClick={() => void revealSecrets()}
                >
                  {revealing ? '查看中…' : '查看'}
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
                {editable && envText.trim() !== '' && (
                  <button
                    type="button"
                    className="text-[13px] font-medium text-primary"
                    onClick={() => setEnvText('')}
                  >
                    清除环境变量
                  </button>
                )}
              </div>
            )}
          </FormField>
          <FormField label="凭证文件">
            {fileexampleed ? (
              <div className="space-y-2">
                <div className="space-y-1 rounded-lg border border-border p-2.5">
                  {(detail?.files ?? []).map((file) => (
                    <div key={file.id} className="flex items-center justify-between gap-2 text-sm">
                      <span className="text-scroll font-mono">{file.name}</span>
                      <span className="shrink-0 text-muted-foreground">{file.sizeBytes} B</span>
                    </div>
                  ))}
                </div>
                <p className="text-xs text-muted-foreground">
                  文件内容已隐藏，
                  <button
                    type="button"
                    className="font-medium text-primary disabled:opacity-50"
                    disabled={revealing}
                    onClick={() => void revealSecrets()}
                  >
                    查看密钥
                  </button>
                  {editable ? '后可编辑' : ''}
                </p>
              </div>
            ) : (
              <CredentialFilesEditor files={files} onChange={setFiles} readOnly={!editable} />
            )}
          </FormField>
        </div>

        {isDetail && detail && repoId !== null && (
          <div className="mt-4 border-t border-border px-4 py-4">
            <div className="mb-2 text-xs font-medium text-muted-foreground">用于</div>
            <RepoCheckList
              repos={manageableRepos}
              selectedIds={accessRepoIds}
              onToggle={(id) =>
                setAccessRepoIds((prev) =>
                  prev.includes(id) ? prev.filter((v) => v !== id) : [...new Set([...prev, id])],
                )
              }
              lockedIds={[repoId]}
              disabled={!editable || frozen || saving}
            />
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
          detail?.canDelete ? (
            detail.canManage ? (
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
              <div className="flex flex-col gap-2">
                <p className="text-center text-xs text-muted-foreground">
                  任务凭证只读，可删除后重新上传
                </p>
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
              </div>
            )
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

      <RepoPicker
        visible={repoPickerOpen}
        title="选择归属代码库"
        repos={manageableRepos}
        disabledId={repoId}
        showCurrent
        onSelect={selectOwner}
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
