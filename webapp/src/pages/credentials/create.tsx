/**
 * CredentialForm — 创建凭证 / 凭证详情与编辑
 *
 * 归属只有个人 / 团队两种（任务临时从任务入口创建）：
 * - 创建：归属默认不选中，未选归属时创建按钮禁用；团队凭证默认 autoMaterialize=false。
 * - 详情：定义卡内的「保存」提交名称/描述/访问说明/环境变量/文件（credential/update，单事务）；
 *   自动授权是独立卡片、即时生效；使用记录只读；删除沿用 destructive outline 按钮，位于定义卡之外。
 * 秘密默认掩码：只有主动点「查看密钥」才调 credential/reveal；未查看且未修改的秘密字段保存时省略。
 * 有改动才可保存；未保存离开（返回 / 手势 / 路由）统一确认；删除独立确认。
 */
import { ChevronDown, Key, Loader2, Trash2 } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { toast } from 'sonner'
import { useOptionalAppRuntime } from '@/app/app-controller'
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
  FormCard,
  FormField,
  Input,
  Switch,
  Textarea,
} from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { isSdkError } from '@/lib/sdk/errors'
import type {
  CreateCredentialParams,
  CredentialDetail,
  CredentialUsageItem,
  UpdateCredentialParams,
} from '@/lib/sdk/modules/credential.js'
import { useUnsavedChanges } from '@/navigation/unsaved-guard'
import { getClient } from '@/services/agent-client'
import { useCredentialStore } from '@/services/credential-store'
import { useTeamStore } from '@/services/team-store'
import { buildFilesPayload } from '@/utils/credential-files'
import { parsePositiveIdParam } from '@/utils/task-id'
import { formatDateTime } from '@/utils/time-format'
import { useCredentialFiles } from './use-credential-files'

const ENV_TEXT_MAX_BYTES = 100 * 1024
const CONFLICT_MESSAGE = '该凭证已被其他终端修改，已刷新为最新；请确认后重新保存'
const EMPTY_FILES_KEY = JSON.stringify(buildFilesPayload([]))

type Ownership = 'personal' | 'team'

type Snapshot = {
  name: string
  description: string
  instructions: string
}

function usageLine(row: CredentialUsageItem): string {
  return [row.agentName, row.computerName].filter(Boolean).join(' · ') || '—'
}

export function CredentialForm() {
  const { id: idParam } = useParams<{ id?: string }>()
  const id = parsePositiveIdParam(idParam)
  const isDetail = !!id
  const navigate = useNavigate()
  const runtime = useOptionalAppRuntime()
  const isSuperAdmin = runtime?.user?.isSuperAdmin === true
  const teams = useTeamStore((state) => state.teams)
  const fetchTeams = useTeamStore((state) => state.fetchTeams)

  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [instructions, setInstructions] = useState('')
  const [envText, setEnvText] = useState('')
  // 创建：归属默认不选中（没有默认值）；详情：只读展示。
  const [ownership, setOwnership] = useState<Ownership | null>(null)
  const [teamId, setTeamId] = useState<number | null>(null)
  const [teamPickerOpen, setTeamPickerOpen] = useState(false)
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
  const [purgeOpen, setPurgeOpen] = useState(false)
  const [pendingAuto, setPendingAuto] = useState(false)
  const [usage, setUsage] = useState<CredentialUsageItem[]>([])
  const [usageFailed, setUsageFailed] = useState(false)
  const [usageLoading, setUsageLoading] = useState(false)
  const [usageKey, setUsageKey] = useState(0)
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
    if (!isDetail) void fetchTeams()
  }, [isDetail, fetchTeams])

  /** get 只回元数据：加载并回到「未查看」掩码态。 */
  const applyDetail = useCallback(
    (data: CredentialDetail) => {
      setDetail(data)
      setName(data.name)
      setDescription(data.description || '')
      setInstructions(data.instructions || '')
      setEnvText('')
      setEnvBaseline('')
      setSecretsRevealed(false)
      loadFromMetadata(data)
      setFilesBaseline(EMPTY_FILES_KEY)
      setSnapshot({
        name: data.name,
        description: data.description || '',
        instructions: data.instructions || '',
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
    setSnapshot({
      name: saved.name,
      description: saved.description || '',
      instructions: saved.instructions || '',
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: usageKey 是重试触发器
  useEffect(() => {
    if (!isDetail || !id) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    setUsageLoading(true)
    setUsageFailed(false)
    void client.credential
      .usage({ credentialId: id, limit: 20 })
      .then((res) => {
        if (!cancelled) setUsage(res.items)
      })
      .catch(() => {
        if (!cancelled) setUsageFailed(true)
      })
      .finally(() => {
        if (!cancelled) setUsageLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [isDetail, id, usageKey])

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

  /** 自动授权独立卡片：即时生效，不随定义卡的「保存」提交。 */
  async function handleToggleAuto(next: boolean) {
    if (!id || !detail) return
    setPendingAuto(true)
    try {
      const updated = await useCredentialStore
        .getState()
        .updateCredential({ id, autoMaterialize: next })
      setDetail(updated)
      toast.success(next ? '新建任务将自动带上该凭证' : '已关闭自动带上')
    } catch (e) {
      toast.error(errorText(e))
    } finally {
      setPendingAuto(false)
    }
  }

  const backToList = () => navigate('/credentials', { replace: true })
  const teamName = detail?.teamName ?? teams.find((team) => team.id === teamId)?.name ?? ''

  const editable = isDetail && detail?.canManage === true && !detail.frozen && !detail.deleted
  const frozen = detail?.frozen === true
  const deleted = detail?.deleted === true
  // 可读不可管理的读者（如团队成员 / 超管）也要能点「查看密钥」reveal 文件正文。
  const filesMasked =
    isDetail && (detail?.files.length ?? 0) > 0 && !secretsRevealed && !frozen && !deleted

  const filesKey = JSON.stringify(toSubmit())
  const metadataDirty =
    isDetail &&
    snapshot !== null &&
    (name !== snapshot.name ||
      description !== snapshot.description ||
      instructions !== snapshot.instructions)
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
    if (!isDetail && ownership === null) return '请选择归属'
    if (!isDetail && ownership === 'team' && teamId === null) return '请选择团队'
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
        const payload: UpdateCredentialParams = {
          id,
          name: name.trim(),
          description: description.trim(),
          instructions,
          expectedUpdatedAt: detail.updatedAt,
        }
        // 秘密字段：未查看且未修改 → 省略；清空 → null；改过 → 新值
        if (envWritable && envDirty) payload.envText = envText === '' ? null : envText
        if (filesWritable && filesDirty) {
          const ops = toSubmitOps()
          payload.upsertFiles = ops.upsertFiles
          payload.removeFiles = ops.removeFiles
        }
        applySaved(await useCredentialStore.getState().updateCredential(payload))
        toast.success('已保存')
        return
      }
      const base: CreateCredentialParams = {
        scope: ownership ?? 'personal',
        name: name.trim(),
        description: description.trim(),
        instructions,
        envText,
        files: toSubmit(),
      }
      if (ownership === 'team' && teamId !== null) base.teamId = teamId
      const created = await useCredentialStore.getState().createCredential(base)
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
      setDeleteOpen(false)
      // 任务临时凭证不在凭证列表；删除后回到所属任务。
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

  async function handlePurge() {
    if (!id) return
    if (!getClient()) return
    setDeleting(true)
    try {
      const result = await getClient()!.credential.delete({ id, purgeDeleted: true })
      const removed = result.removedFromTasks ?? 0
      toast.success(removed > 0 ? `已彻底删除，并从 ${String(removed)} 个任务移除` : '已彻底删除')
      setPurgeOpen(false)
      backToList()
    } catch (e) {
      setError(errorText(e))
      setDeleting(false)
    }
  }

  const canSave = isDetail
    ? dirty && !saving && !!name.trim() && editable
    : !!name.trim() &&
      !saving &&
      ownership !== null &&
      (ownership === 'personal' || teamId !== null)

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

      <div className="flex-1 overflow-auto pb-6">
        {frozen && (
          <div className="mx-4 mt-3 rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
            该凭证已冻结，暂不可用；请联系管理员处理归属或删除。
          </div>
        )}
        {deleted && (
          <div className="mx-4 mt-3 rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive">
            该凭证已被删除，仅超级管理员可见；可彻底删除，不可恢复。
          </div>
        )}

        {/* 定义卡：字段 + 保存（保存按钮在卡内、字段之后） */}
        <FormCard className="mt-4">
          {isDetail && detail && (
            <FormField label="归属">
              <span className="text-[15px] text-foreground">
                {detail.scope === 'task'
                  ? '任务 · ' + (detail.taskTitle ?? '')
                  : detail.scope === 'personal'
                    ? '个人 · ' + (detail.ownerName ?? '我')
                    : '团队 · ' + (detail.teamName ?? '')}
              </span>
            </FormField>
          )}
          {!isDetail && (
            <>
              <FormField label="归属" required>
                <div className="grid grid-cols-2 gap-2">
                  <Button
                    type="button"
                    variant={ownership === 'personal' ? 'primary' : 'outline'}
                    onClick={() => setOwnership('personal')}
                    disabled={saving}
                  >
                    仅自己
                  </Button>
                  <Button
                    type="button"
                    variant={ownership === 'team' ? 'primary' : 'outline'}
                    onClick={() => setOwnership('team')}
                    disabled={saving || teams.length === 0}
                  >
                    团队
                  </Button>
                </div>
                {teams.length === 0 ? (
                  <p className="mt-2 text-sm text-muted-foreground">你还没有加入任何团队</p>
                ) : (
                  ownership === null && (
                    <p className="mt-2 text-sm text-muted-foreground">请选择归属</p>
                  )
                )}
              </FormField>
              {ownership === 'team' && teams.length > 0 && (
                <FormField label="团队" required>
                  <button
                    type="button"
                    onClick={() => setTeamPickerOpen(true)}
                    disabled={saving}
                    className="flex w-full items-center justify-between gap-2 rounded-lg border border-border bg-background px-3 py-2.5 text-left text-[15px] leading-[22px] disabled:opacity-50"
                  >
                    <span className={teamId === null ? 'text-muted-foreground' : 'text-foreground'}>
                      {teamId === null ? '请选择团队' : teamName}
                    </span>
                    <ChevronDown size={16} className="shrink-0 text-muted-foreground" />
                  </button>
                </FormField>
              )}
            </>
          )}
          <FormField label="名称" required>
            <Input
              type="text"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如 阿里云 OSS"
              autoComplete="off"
              disabled={saving || (isDetail && !editable)}
            />
          </FormField>
          <FormField label="描述">
            <Input
              type="text"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="可选"
              autoComplete="off"
              disabled={saving || (isDetail && !editable)}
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
              disabled={saving || (isDetail && !editable)}
            />
          </FormField>
          <FormField label="环境变量">
            {isDetail && detail?.envConfigured === true && !secretsRevealed ? (
              <div className="flex items-center justify-between gap-2 rounded-lg border border-border bg-muted/30 px-3 py-2.5">
                <span className="font-mono text-sm text-muted-foreground">••••••••</span>
                <button
                  type="button"
                  className="text-[13px] font-medium text-primary disabled:opacity-50"
                  disabled={revealing || detail.canReveal !== true}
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
                  disabled={saving || (isDetail && !editable)}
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
            {filesMasked ? (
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
                    disabled={revealing || detail?.canReveal !== true}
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

          {error && (
            <div className="mx-4 mb-3 flex items-start gap-2 rounded-lg bg-destructive/10 px-3 py-2.5 text-sm text-destructive">
              <span className="mt-0.5 shrink-0">⚠</span>
              <span>{error}</span>
            </div>
          )}

          {(isDetail ? editable : true) && (
            <div className="px-4 pb-4">
              <Button
                variant="primary"
                size="lg"
                className="w-full"
                onClick={() => void handleSave()}
                disabled={!canSave}
              >
                {saving && <Loader2 size={16} className="mr-1.5 animate-spin" />}
                {isDetail ? '保存' : '创建'}
              </Button>
            </div>
          )}
          {isDetail && !editable && !frozen && !deleted && (
            <p className="px-4 pb-4 text-center text-xs text-muted-foreground">
              你没有管理该凭证的权限
            </p>
          )}
        </FormCard>

        {/* 自动授权：独立卡片、即时生效；仅团队凭证 */}
        {isDetail && detail?.scope === 'team' && (
          <FormCard className="mt-5">
            <div className="flex min-h-[52px] items-center gap-3 px-4 py-3">
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="text-[15px] text-[#344054]">自动授权</span>
                  <span className="rounded bg-primary/10 px-1.5 py-0.5 text-[11px] text-primary">
                    即时生效
                  </span>
                </div>
                <p className="mt-1 text-[12px] leading-relaxed text-muted-foreground">
                  开启后，之后新建的本团队任务会自动带上该凭证；已有任务不受影响。
                </p>
              </div>
              <Switch
                checked={detail.autoMaterialize}
                disabled={!editable || pendingAuto}
                onCheckedChange={(next) => void handleToggleAuto(next)}
                aria-label="自动授权"
              />
            </div>
          </FormCard>
        )}

        {/* 使用记录：只读，在保存区之外 */}
        {isDetail && (
          <FormCard className="mt-5">
            <div className="px-4 py-3.5">
              <div className="text-[13px] text-muted-foreground">使用记录</div>
              {usageLoading ? (
                <div className="mt-2 text-[15px] text-muted-foreground">加载中…</div>
              ) : usageFailed ? (
                <div className="mt-2 flex items-center gap-2">
                  <span className="text-[15px] text-destructive">使用记录加载失败</span>
                  <button
                    type="button"
                    onClick={() => setUsageKey((value) => value + 1)}
                    className="text-[14px] font-medium text-primary"
                  >
                    重试
                  </button>
                </div>
              ) : usage.length === 0 ? (
                <div className="mt-2 text-[15px] text-muted-foreground">暂无使用记录</div>
              ) : (
                <div className="mt-1 divide-y divide-border">
                  {usage.map((row) => (
                    <div key={row.id} className="flex items-center gap-2 py-2 text-[14px]">
                      <div className="min-w-0 flex-1">
                        <div className="text-scroll text-[#101828]">
                          {row.taskTitle ?? '任务 #' + String(row.taskId ?? '')}
                        </div>
                        <div className="truncate text-[12px] text-muted-foreground">
                          {usageLine(row)} · {formatDateTime(row.createdAt)}
                        </div>
                      </div>
                      <span
                        className={
                          row.outcome === 'success'
                            ? 'shrink-0 text-[12px] text-emerald-600'
                            : 'shrink-0 text-[12px] text-destructive'
                        }
                      >
                        {row.outcome === 'success' ? '成功' : '失败'}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </FormCard>
        )}

        {/* 危险区：定义卡之外，沿用 destructive outline 按钮 */}
        {isDetail && detail?.canDelete === true && !deleted && (
          <div className="mt-5 px-4">
            <Button
              variant="outline"
              size="lg"
              className="w-full border-destructive/30 text-destructive"
              onClick={() => setDeleteOpen(true)}
              disabled={saving || deleting}
            >
              {deleting ? (
                <Loader2 size={16} className="mr-1.5 animate-spin" />
              ) : (
                <Trash2 size={16} className="mr-1.5" />
              )}
              删除凭证
            </Button>
          </div>
        )}
        {isDetail && deleted && isSuperAdmin && (
          <div className="mt-5 px-4">
            <Button
              variant="outline"
              size="lg"
              className="w-full border-destructive/30 text-destructive"
              onClick={() => setPurgeOpen(true)}
              disabled={deleting}
            >
              {deleting ? (
                <Loader2 size={16} className="mr-1.5 animate-spin" />
              ) : (
                <Trash2 size={16} className="mr-1.5" />
              )}
              彻底删除
            </Button>
          </div>
        )}
      </div>

      <PickerModal
        visible={teamPickerOpen}
        title="选择团队"
        items={teams.map<PickerItem>((team) => ({ id: team.id, label: team.name }))}
        selectedId={teamId}
        onSelect={(item) => {
          if (typeof item.id === 'number') setTeamId(item.id)
          setTeamPickerOpen(false)
        }}
        onClose={() => setTeamPickerOpen(false)}
        searchable
        searchPlaceholder="搜索团队"
        searchEmptyText="没有找到匹配的团队"
        emptyText="你还没有加入任何团队"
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
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void handleDelete()}
              disabled={deleting}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={purgeOpen} onOpenChange={setPurgeOpen}>
        <DrawerContent>
          <DrawerHeader className="text-left">
            <DrawerTitle>彻底删除「{name || '凭证'}」</DrawerTitle>
            <DrawerDescription className="mt-2 leading-6">
              会同时从所有任务移除该凭证，不可恢复。
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button
              variant="destructive"
              size="lg"
              onClick={() => void handlePurge()}
              disabled={deleting}
            >
              {deleting && <Loader2 size={16} className="mr-1.5 animate-spin" />}
              {deleting ? '删除中…' : '彻底删除'}
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </PageLayout>
  )
}
