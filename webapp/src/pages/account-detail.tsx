import { Brain, ChevronRight, RefreshCw, User } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate, useParams } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import { errorText } from '@/lib/sdk'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import {
  type AccountActionResult,
  AccountActionResultDrawer,
} from '@/pages/account-action-result-drawer'
import { getClient } from '@/services/agent-client'
import { useUserStore } from '@/services/user-store'
import { parsePositiveIdParam } from '@/utils/task-id'

type ConfirmationAction =
  | 'disable'
  | 'restore'
  | 'revoke'
  | 'promote'
  | 'demote'
  | 'readonly'
  | 'writable'
type Confirmation = { user: HumanUser; action: ConfirmationAction } | null

function confirmationTitle(action: ConfirmationAction): string {
  return {
    disable: '停用账号',
    restore: '恢复账号',
    revoke: '撤销全部登录',
    promote: '设为超级管理员',
    demote: '取消超级管理员',
    readonly: '设为只读',
    writable: '取消只读',
  }[action]
}

function confirmationDescription(action: ConfirmationAction, isSelf: boolean): string {
  if (action === 'disable')
    return '停用后，该账号会立即退出所有 Web 和 App；电脑、智能体、任务和运行中的智能体对话不受影响。'
  if (action === 'restore') return '恢复后，该账号可以重新登录。'
  if (action === 'promote') return '设为超级管理员后，该账号拥有全部系统权限。'
  if (action === 'demote') return '取消后，该账号只保留普通用户权限。'
  // 验收/演示要造只读账号就走这个入口（第二个账号 + 设为只读）；不要直接改 users.isReadOnly，
  // 那会绕过服务端「不能把当前登录账号设为只读」的保护（human-auth applySetReadOnly）。
  if (action === 'readonly')
    return '设为只读后，该账号只能浏览：不能发评论、建任务或做任何修改，点写操作会看到只读提示。'
  if (action === 'writable') return '取消后，该账号可以正常发评论、建任务和修改。'
  return isSelf
    ? '这会退出你当前及其他设备上的全部登录。'
    : '这会退出该账号在 Web 和 App 上的全部登录。'
}

/**
 * 用户详情 — 公开信息 + 记忆入口；管理操作仅超级管理员可见。
 * 普通成员只能看到名称/角色/状态/账号与其他人的记忆。
 */
export function AccountDetail() {
  const { userId: userIdParam } = useParams<{ userId: string }>()
  const userId = parsePositiveIdParam(userIdParam)
  const navigate = useNavigate()
  const runtime = useAppRuntime()
  const users = useUserStore((state) => state.users)
  const usersLoading = useUserStore((state) => state.loading)
  const usersError = useUserStore((state) => state.error)
  const fetchUsers = useUserStore((state) => state.fetchUsers)
  const isSuperAdmin = runtime.user?.isSuperAdmin === true

  const [memoryCount, setMemoryCount] = useState<number | undefined>(undefined)
  const [confirmation, setConfirmation] = useState<Confirmation>(null)
  const [confirming, setConfirming] = useState(false)
  // 确认弹层里的失败要显示在弹层内：页面主体的 error 会被遮罩挡住，用户只会觉得点了没反应。
  const [confirmError, setConfirmError] = useState('')
  const [result, setResult] = useState<AccountActionResult | null>(null)
  const [error, setError] = useState('')

  const user = userId === undefined ? undefined : users.find((item) => item.id === userId)

  useEffect(() => {
    if (userId === undefined) return
    if (users.length === 0 && !usersLoading && !usersError) void fetchUsers()
  }, [userId, users.length, usersLoading, usersError, fetchUsers])

  useEffect(() => {
    if (userId === undefined) return
    const client = getClient()
    if (!client) return
    let cancelled = false
    void client.memory
      .list({ userId, kind: 'quote', status: ['unverified', 'verified'] })
      .then((items) => {
        if (!cancelled) setMemoryCount(items.length)
      })
      .catch(() => {
        if (!cancelled) setMemoryCount(undefined)
      })
    return () => {
      cancelled = true
    }
  }, [userId])

  if (userId === undefined || (!user && !usersLoading && usersError)) {
    return (
      <PageLayout>
        <PageHeader title="用户详情" backButton="/account" />
        <div className="flex flex-1 items-center justify-center px-6">
          <p className="text-sm text-muted-foreground">{usersError ?? '用户不存在'}</p>
        </div>
      </PageLayout>
    )
  }

  if (!user) {
    return (
      <PageLayout>
        <PageHeader title="用户详情" backButton="/account" />
        <div className="flex flex-1 items-center justify-center px-6">
          <p className="text-sm text-muted-foreground">加载中…</p>
        </div>
      </PageLayout>
    )
  }

  const self = user.id === runtime.user?.id

  async function createReset() {
    const client = getClient()
    if (!client || !user) return
    setError('')
    try {
      const value = await client.user.createPasswordReset(user.id)
      setResult({
        account: user.account,
        code: value.resetCode,
        url: value.resetUrl,
        expiresAt: value.expiresAt,
        kind: 'reset',
      })
    } catch (cause) {
      setError(friendlyError(cause))
    }
  }

  async function confirmAction() {
    if (!confirmation) return
    const client = getClient()
    if (!client) return
    const { user: target, action } = confirmation
    setConfirming(true)
    setConfirmError('')
    try {
      if (action === 'revoke') {
        await client.user.revokeSessions(target.id)
        if (target.id === runtime.user?.id) await runtime.logout()
      } else if (action === 'readonly' || action === 'writable') {
        await client.user.setReadOnly(target.id, action === 'readonly')
      } else if (action === 'promote' || action === 'demote') {
        await client.user.setSuperAdmin(target.id, action === 'promote')
        if (target.id === runtime.user?.id) await runtime.refreshUser()
      } else {
        await client.user.disable(target.id, action === 'disable')
      }
      await fetchUsers()
      setConfirmation(null)
    } catch (cause) {
      setConfirmError(friendlyError(cause))
    } finally {
      setConfirming(false)
    }
  }

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="用户详情" backButton="/account" />
      <main
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="bg-background px-4 py-6 text-center">
          <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-full bg-muted text-muted-foreground">
            <User size={30} />
          </div>
          <div className="mt-3 text-scroll text-[17px] font-semibold text-foreground">
            {user.displayName}
          </div>
          <div className="mt-1 text-xs text-muted-foreground">
            {user.isSuperAdmin ? '超级管理员' : '普通用户'}
            {user.isReadOnly ? ' · 只读' : ''} · {user.status === 'active' ? '正常' : '已停用'}
            {self ? ' · 本人' : ''}
          </div>
        </div>

        <div className="mt-2 bg-background">
          <InfoRow label="账号" value={user.account} />
        </div>

        <div className="mt-2 bg-background">
          <button
            type="button"
            className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-[17px] active:bg-muted"
            onClick={() => navigate(`/users/${user.id}/memories`)}
          >
            <span className="flex items-center gap-3 text-foreground">
              <Brain size={20} className="text-muted-foreground" />
              记忆
            </span>
            <span className="flex items-center gap-1 text-muted-foreground">
              {memoryCount !== undefined && (
                <span className="text-sm tabular-nums text-muted-foreground/50">{memoryCount}</span>
              )}
              <ChevronRight size={18} className="text-muted-foreground/50" />
            </span>
          </button>
        </div>

        {(isSuperAdmin || self) && (
          <section className="mt-2 bg-background px-4 py-4">
            <h2 className="text-sm text-muted-foreground">
              {isSuperAdmin ? '管理操作' : '账号操作'}
            </h2>
            <div className="mt-3 flex flex-wrap gap-2">
              {isSuperAdmin && user.status === 'active' && (
                <Button size="sm" variant="outline" onClick={() => void createReset()}>
                  <RefreshCw size={14} className="mr-1" />
                  生成重置码
                </Button>
              )}
              <Button
                size="sm"
                variant="outline"
                onClick={() => setConfirmation({ user, action: 'revoke' })}
              >
                撤销全部登录
              </Button>
              {isSuperAdmin && !self && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setConfirmation({
                      user,
                      action: user.isReadOnly ? 'writable' : 'readonly',
                    })
                  }
                >
                  {user.isReadOnly ? '取消只读' : '设为只读'}
                </Button>
              )}
              {isSuperAdmin && !self && (
                <Button
                  size="sm"
                  variant={user.status === 'active' ? 'destructive' : 'outline'}
                  onClick={() =>
                    setConfirmation({
                      user,
                      action: user.status === 'active' ? 'disable' : 'restore',
                    })
                  }
                >
                  {user.status === 'active' ? '停用' : '恢复'}
                </Button>
              )}
              {isSuperAdmin && (
                <Button
                  size="sm"
                  variant="outline"
                  onClick={() =>
                    setConfirmation({
                      user,
                      action: user.isSuperAdmin ? 'demote' : 'promote',
                    })
                  }
                >
                  {user.isSuperAdmin ? '取消超级管理员' : '设为超级管理员'}
                </Button>
              )}
            </div>
            {error && (
              <p role="alert" className="mt-2 text-sm text-destructive">
                {error}
              </p>
            )}
          </section>
        )}
      </main>

      <AccountActionResultDrawer result={result} onClose={() => setResult(null)} />

      <Modal
        open={confirmation !== null}
        onOpenChange={(open) => {
          if (open) return
          setConfirmation(null)
          setConfirmError('')
        }}
        variant="confirm"
        busy={confirming}
        headerExtra={
          confirmError ? (
            <p role="alert" className="mt-2 text-sm text-destructive">
              {confirmError}
            </p>
          ) : undefined
        }
        title={confirmation ? confirmationTitle(confirmation.action) : ''}
        description={
          confirmation
            ? confirmationDescription(
                confirmation.action,
                confirmation.user.id === runtime.user?.id,
              )
            : ''
        }
        footer={
          <>
            <Button
              variant={confirmation?.action === 'disable' ? 'destructive' : 'primary'}
              disabled={confirming}
              onClick={() => void confirmAction()}
            >
              确认
            </Button>
            <Button
              variant="outline"
              disabled={confirming}
              onClick={() => {
                setConfirmation(null)
                setConfirmError('')
              }}
            >
              取消
            </Button>
          </>
        }
      />
    </PageLayout>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 px-4 py-3">
      <span className="shrink-0 text-[17px] text-foreground">{label}</span>
      <span className="min-w-0 truncate text-sm text-muted-foreground">{value}</span>
    </div>
  )
}

function friendlyError(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
  if (code === 'AccountAlreadyExists') return errorText(cause, '该账号已存在，请直接登录')
  if (code === 'AccountDisabled') return errorText(cause, '该账号已停用，请先恢复后再操作')
  if (code === 'CannotDisableSelf') return errorText(cause, '不能停用当前登录账号')
  if (code === 'LastSuperAdmin') return errorText(cause, '至少需要保留一名启用的超级管理员')
  if (code === 'ActionAlreadyUsed') return errorText(cause, '该邀请码或重置码已使用，不能撤销')
  return errorText(cause)
}
