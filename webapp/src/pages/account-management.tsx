import { ArrowLeft, ChevronRight, UserPlus } from 'lucide-react'
import { useCallback, useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { toast } from 'sonner'
import { useAppRuntime } from '@/app/app-controller'
import { Button, Input } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import type { AccountAction } from '@/lib/sdk/modules/user'
import {
  type AccountActionResult,
  AccountActionResultDrawer,
} from '@/pages/account-action-result-drawer'
import { getClient } from '@/services/agent-client'
import { useUserStore } from '@/services/user-store'

/**
 * 用户列表 — 邀请新用户 + 成员列表 + 最近账号操作。
 * 行内不再放管理按钮：点整行进入用户详情，特权操作在详情页。
 */
export function AccountManagement() {
  const navigate = useNavigate()
  const runtime = useAppRuntime()
  const users = useUserStore((s) => s.users)
  const fetchUsers = useUserStore((s) => s.fetchUsers)
  const [actions, setActions] = useState<AccountAction[]>([])
  const [inviteAccount, setInviteAccount] = useState('')
  const [result, setResult] = useState<AccountActionResult | null>(null)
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
      const value = await client.user.createInvite(inviteAccount)
      setResult({
        account: inviteAccount.trim().toLowerCase(),
        code: value.inviteCode,
        url: value.inviteUrl,
        expiresAt: value.expiresAt,
        kind: 'invite',
      })
      setInviteAccount('')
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
            value={inviteAccount}
            onChange={(event) => setInviteAccount(event.target.value)}
            type="text"
            inputMode="email"
            autoCapitalize="none"
            placeholder="用户名或邮箱"
          />
          <Button onClick={() => void createInvite()} disabled={inviteAccount.trim().length === 0}>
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
            <button
              key={user.id}
              type="button"
              aria-label={`查看用户 ${user.displayName}`}
              onClick={() => navigate(`/account/${user.id}`)}
              className="flex w-full items-center gap-3 border-b border-border px-4 py-3 text-left last:border-0 active:bg-muted/50"
            >
              <div className="min-w-0 flex-1">
                <div className="text-scroll font-medium text-foreground">
                  {user.displayName}
                  {self && <span className="ml-2 text-xs text-primary">本人</span>}
                </div>
                <div className="text-scroll text-sm text-muted-foreground">{user.account}</div>
              </div>
              <div className="flex shrink-0 flex-col items-end gap-1 text-xs text-muted-foreground">
                <span>{user.isSuperAdmin ? '超级管理员' : '普通用户'}</span>
                <span>{user.status === 'active' ? '正常' : '已停用'}</span>
              </div>
              <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
            </button>
          )
        })}
      </section>
      {actions.length > 0 && (
        <section className="mt-2 bg-background p-4">
          <h2 className="font-medium">最近账号操作</h2>
          {actions.slice(0, 10).map((action) => (
            <div
              key={action.id}
              className="flex items-center justify-between border-b border-border py-2 text-sm last:border-0"
            >
              <span>
                {action.actionType === 'invite' ? '邀请' : '密码重置'} · {action.account}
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
      )}

      <AccountActionResultDrawer result={result} onClose={() => setResult(null)} />
    </main>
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

function statusLabel(status: AccountAction['status']): string {
  return { pending: '待使用', used: '已使用', revoked: '已撤销', expired: '已过期' }[status]
}
