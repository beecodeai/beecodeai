import { ArrowLeft, Copy, RefreshCw, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
  Input,
} from '@/components/ui'
import { useUserCardStore } from '@/components/user-card/user-card-store'
import { errorText } from '@/lib/sdk'
import type { HumanUser } from '@/lib/sdk/modules/auth'
import type { AccountAction } from '@/lib/sdk/modules/user'
import { getClient } from '@/services/agent-client'
import { useUserStore } from '@/services/user-store'

type Result = {
  email: string
  code: string
  url: string
  expiresAt: number
  kind: 'invite' | 'reset'
}
type ConfirmationAction = 'disable' | 'restore' | 'revoke' | 'promote' | 'demote'
type Confirmation = { user: HumanUser; action: ConfirmationAction } | null

function confirmationTitle(action: ConfirmationAction): string {
  return {
    disable: '停用账号',
    restore: '恢复账号',
    revoke: '撤销全部登录',
    promote: '设为超级管理员',
    demote: '取消超级管理员',
  }[action]
}

function confirmationDescription(action: ConfirmationAction, isSelf: boolean): string {
  if (action === 'disable')
    return '停用后，该账号会立即退出所有 Web 和 App；电脑、智能体、任务和运行中的智能体对话不受影响。'
  if (action === 'restore') return '恢复后，该账号可以重新登录。'
  if (action === 'promote') return '设为超级管理员后，该账号拥有全部系统权限。'
  if (action === 'demote') return '取消后，该账号只保留普通用户权限。'
  return isSelf
    ? '这会退出你当前及其他设备上的全部登录。'
    : '这会退出该账号在 Web 和 App 上的全部登录。'
}

export function AccountManagement() {
  const navigate = useNavigate()
  const runtime = useAppRuntime()
  const isSuperAdmin = runtime.user?.isSuperAdmin === true
  const users = useUserStore((s) => s.users)
  const fetchUsers = useUserStore((s) => s.fetchUsers)
  const [actions, setActions] = useState<AccountAction[]>([])
  const [inviteEmail, setInviteEmail] = useState('')
  const [result, setResult] = useState<Result | null>(null)
  const [confirmation, setConfirmation] = useState<Confirmation>(null)
  const [revokingActionId, setRevokingActionId] = useState<number | null>(null)
  const [error, setError] = useState('')

  const load = useCallback(async () => {
    const client = getClient()
    if (!client) return
    const [, nextActions] = await Promise.all([
      fetchUsers({ throwOnError: true }),
      client.user.listAccountActions(),
    ])
    setActions(nextActions.items)
  }, [fetchUsers])
  useEffect(() => {
    void load().catch((cause) => setError(errorText(cause)))
  }, [load])

  async function createInvite() {
    const client = getClient()
    if (!client) return
    setError('')
    try {
      const value = await client.user.createInvite(inviteEmail)
      setResult({
        email: inviteEmail.trim().toLowerCase(),
        code: value.inviteCode,
        url: value.inviteUrl,
        expiresAt: value.expiresAt,
        kind: 'invite',
      })
      setInviteEmail('')
      await load()
    } catch (cause) {
      setError(friendlyError(cause))
    }
  }

  async function createReset(user: HumanUser) {
    const client = getClient()
    if (!client) return
    try {
      const value = await client.user.createPasswordReset(user.id)
      setResult({
        email: user.email,
        code: value.resetCode,
        url: value.resetUrl,
        expiresAt: value.expiresAt,
        kind: 'reset',
      })
      await load()
    } catch (cause) {
      setError(friendlyError(cause))
    }
  }

  async function confirmAction() {
    if (!confirmation) return
    const client = getClient()
    if (!client) return
    const { user, action } = confirmation
    setConfirmation(null)
    try {
      if (action === 'revoke') {
        await client.user.revokeSessions(user.id)
        if (user.id === runtime.user?.id) await runtime.logout()
      } else if (action === 'promote' || action === 'demote') {
        await client.user.setSuperAdmin(user.id, action === 'promote')
        if (user.id === runtime.user?.id) await runtime.refreshUser()
      } else await client.user.disable(user.id, action === 'disable')
      await load()
    } catch (cause) {
      setError(friendlyError(cause))
    }
  }

  async function revokeAccountAction(action: AccountAction) {
    const client = getClient()
    if (!client || revokingActionId !== null) return
    setError('')
    setRevokingActionId(action.id)
    try {
      await client.user.revokeAccountAction(action.id)
      toast.success(action.actionType === 'invite' ? '邀请码已撤销' : '重置码已撤销')
      await load()
    } catch (cause) {
      setError(friendlyError(cause))
    } finally {
      setRevokingActionId(null)
    }
  }

  return (
    <main className="min-h-full bg-muted pb-8">
      <header className="flex items-center gap-3 bg-background px-4 py-3">
        <button type="button" aria-label="返回" onClick={() => navigate(-1)}>
          <ArrowLeft />
        </button>
        <h1 className="text-lg font-semibold">用户</h1>
      </header>
      <section className="mt-2 bg-background p-4">
        <h2 className="font-medium">邀请新用户</h2>
        <p className="mt-1 text-sm text-muted-foreground">
          受邀员工将获得一个普通账号，可登录并参与其被加入的代码库协作。
        </p>
        <div className="mt-3 flex gap-2">
          <Input
            value={inviteEmail}
            onChange={(event) => setInviteEmail(event.target.value)}
            type="email"
            placeholder="用户邮箱"
          />
          <Button onClick={() => void createInvite()}>
            <UserPlus size={16} className="mr-1" />
            邀请
          </Button>
        </div>
        {error && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {error}
          </p>
        )}
      </section>
      <section className="mt-2 bg-background">
        {users.map((user) => {
          const self = user.id === runtime.user?.id
          return (
            <div key={user.id} className="border-b border-border px-4 py-3 last:border-0">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="font-medium">
                    <button
                      type="button"
                      onClick={() => useUserCardStore.getState().open(user.id)}
                      className="text-left active:opacity-70"
                    >
                      {user.displayName}
                    </button>
                    {self && <span className="ml-2 text-xs text-primary">本人</span>}
                  </div>
                  <div className="truncate text-sm text-muted-foreground">{user.email}</div>
                </div>
                <div className="flex shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
                  <span>{user.isSuperAdmin ? '超级管理员' : '普通用户'}</span>
                  <span>{user.status === 'active' ? '正常' : '已停用'}</span>
                </div>
              </div>
              <div className="mt-3 flex flex-wrap gap-2">
                {isSuperAdmin && user.status === 'active' && (
                  <Button size="sm" variant="outline" onClick={() => void createReset(user)}>
                    <RefreshCw size={14} className="mr-1" />
                    生成重置码
                  </Button>
                )}
                {(isSuperAdmin || self) && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setConfirmation({ user, action: 'revoke' })}
                  >
                    撤销全部登录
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
                      setConfirmation({ user, action: user.isSuperAdmin ? 'demote' : 'promote' })
                    }
                  >
                    {user.isSuperAdmin ? '取消超级管理员' : '设为超级管理员'}
                  </Button>
                )}
              </div>
            </div>
          )
        })}
      </section>
      <section className="mt-2 bg-background p-4">
        <h2 className="font-medium">最近账号操作</h2>
        {actions.slice(0, 10).map((action) => (
          <div
            key={action.id}
            className="flex items-center justify-between border-b border-border py-2 text-sm last:border-0"
          >
            <span>
              {action.actionType === 'invite' ? '邀请' : '密码重置'} · {action.email}
            </span>
            <div className="flex items-center gap-2">
              <span className="text-muted-foreground">{statusLabel(action.status)}</span>
              {action.status === 'pending' && (
                <Button
                  size="sm"
                  variant="outline"
                  disabled={revokingActionId !== null}
                  onClick={() => void revokeAccountAction(action)}
                >
                  {revokingActionId === action.id ? '撤销中…' : '撤销'}
                </Button>
              )}
            </div>
          </div>
        ))}
      </section>

      <Drawer open={result !== null} onOpenChange={(open) => !open && setResult(null)}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{result?.kind === 'invite' ? '邀请已创建' : '重置码已创建'}</DrawerTitle>
            <DrawerDescription className="mt-2">
              {result?.email}
              <br />
              关闭后不再显示，只能重新生成。
            </DrawerDescription>
          </DrawerHeader>
          {result && (
            <div className="space-y-3 px-4 py-4">
              <div className="rounded-lg bg-muted p-4 text-center font-mono text-xl tracking-wider">
                {result.code}
              </div>
              <div className="break-all rounded-lg bg-muted p-3 text-sm">{result.url}</div>
              <div className="text-sm text-muted-foreground">
                有效期至 {new Date(result.expiresAt).toLocaleString()}
              </div>
            </div>
          )}
          <DrawerFooter>
            {result && (
              <>
                <Button
                  variant="outline"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(result.code)
                      .then(() =>
                        toast.success(result?.kind === 'invite' ? '邀请码已复制' : '重置码已复制'),
                      )
                  }
                >
                  <Copy size={16} className="mr-2" />
                  {result?.kind === 'invite' ? '复制邀请码' : '复制重置码'}
                </Button>
                <Button
                  variant="outline"
                  onClick={() =>
                    void navigator.clipboard
                      .writeText(result.url)
                      .then(() => toast.success('Web 链接已复制'))
                  }
                >
                  <Copy size={16} className="mr-2" />
                  复制 Web 链接
                </Button>
              </>
            )}
          </DrawerFooter>
        </DrawerContent>
      </Drawer>

      <Drawer open={confirmation !== null} onOpenChange={(open) => !open && setConfirmation(null)}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>{confirmation ? confirmationTitle(confirmation.action) : ''}</DrawerTitle>
            <DrawerDescription className="mt-2">
              {confirmation
                ? confirmationDescription(
                    confirmation.action,
                    confirmation.user.id === runtime.user?.id,
                  )
                : ''}
            </DrawerDescription>
          </DrawerHeader>
          <DrawerFooter>
            <Button
              variant={confirmation?.action === 'disable' ? 'destructive' : 'primary'}
              onClick={() => void confirmAction()}
            >
              确认
            </Button>
            <Button variant="outline" onClick={() => setConfirmation(null)}>
              取消
            </Button>
          </DrawerFooter>
        </DrawerContent>
      </Drawer>
    </main>
  )
}

function friendlyError(cause: unknown): string {
  const code = cause && typeof cause === 'object' && 'code' in cause ? String(cause.code) : ''
  if (code === 'AccountAlreadyExists') return errorText(cause, '该邮箱已有账号，请直接登录')
  if (code === 'AccountDisabled') return errorText(cause, '该账号已停用，请先恢复后再操作')
  if (code === 'CannotDisableSelf') return errorText(cause, '不能停用当前登录账号')
  if (code === 'LastSuperAdmin') return errorText(cause, '至少需要保留一名启用的超级管理员')
  if (code === 'ActionAlreadyUsed') return errorText(cause, '该邀请码或重置码已使用，不能撤销')
  return errorText(cause)
}

function statusLabel(status: AccountAction['status']): string {
  return { pending: '待使用', used: '已使用', revoked: '已撤销', expired: '已过期' }[status]
}
