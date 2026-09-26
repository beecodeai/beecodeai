import { useEffect, useRef } from 'react'
import { Button } from '@/components/ui'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { useUserStore } from '@/services/user-store'
import { useUserCardStore } from './user-card-store'

/**
 * 用户名片 — App 级只读底部弹层。
 *
 * 只回答「这是谁、怎么联系、是不是管理员、还能不能用」，不含任何操作。
 * 数据来自全局 user-store；只有在 store 尚未加载（深链/刷新）时才补一次 fetchUsers。
 */
export function UserCardSheet() {
  const userId = useUserCardStore((state) => state.userId)
  const close = useUserCardStore((state) => state.close)
  const users = useUserStore((state) => state.users)
  const loading = useUserStore((state) => state.loading)
  const error = useUserStore((state) => state.error)
  const fetchUsers = useUserStore((state) => state.fetchUsers)
  const fetchedRef = useRef<number | null>(null)

  useEffect(() => {
    if (userId === null) {
      fetchedRef.current = null
      return
    }
    return pushOverlayBackHandler(close)
  }, [userId, close])

  useEffect(() => {
    if (userId === null || loading || error || users.length > 0) return
    if (fetchedRef.current === userId) return
    fetchedRef.current = userId
    void fetchUsers()
  }, [userId, users.length, loading, error, fetchUsers])

  const user = userId === null ? undefined : users.find((item) => item.id === userId)
  const showLoading = user === undefined && !error && (loading || users.length === 0)

  function retry() {
    if (userId === null) return
    fetchedRef.current = userId
    void fetchUsers()
  }

  return (
    <Drawer open={userId !== null} onOpenChange={(open) => !open && close()}>
      <DrawerContent aria-describedby={undefined} className="min-h-0">
        {user ? (
          <>
            <DrawerHeader className="pb-2">
              <div className="flex items-center justify-center gap-2">
                <DrawerTitle>{user.displayName}</DrawerTitle>
                {user.isSuperAdmin && (
                  <span className="rounded-full bg-primary/10 px-2 py-0.5 text-xs font-medium text-primary">
                    超级管理员
                  </span>
                )}
              </div>
            </DrawerHeader>
            <div className="px-4 pb-6">
              <InfoRow label="邮箱" value={user.email} />
              {user.status === 'disabled' && <InfoRow label="状态" value="已停用" destructive />}
            </div>
          </>
        ) : (
          <>
            <DrawerTitle className="sr-only">用户名片</DrawerTitle>
            {error ? (
              <StateBlock message="用户资料加载失败" actionLabel="重试" onAction={retry} />
            ) : showLoading ? (
              <StateBlock message="加载中…" />
            ) : (
              <StateBlock message="用户不存在" actionLabel="关闭" onAction={close} />
            )}
          </>
        )}
      </DrawerContent>
    </Drawer>
  )
}

function InfoRow({
  label,
  value,
  destructive = false,
}: {
  label: string
  value: string
  destructive?: boolean
}) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-border py-3 text-[16px] last:border-0">
      <span className="shrink-0 text-foreground">{label}</span>
      <span
        className={destructive ? 'truncate text-destructive' : 'truncate text-muted-foreground'}
      >
        {value}
      </span>
    </div>
  )
}

function StateBlock({
  message,
  actionLabel,
  onAction,
}: {
  message: string
  actionLabel?: string
  onAction?: () => void
}) {
  return (
    <div className="flex flex-col items-center gap-4 px-6 py-12 text-center">
      <p className="text-[16px] text-muted-foreground">{message}</p>
      {actionLabel && onAction && (
        <Button variant={actionLabel === '重试' ? 'primary' : 'outline'} onClick={onAction}>
          {actionLabel}
        </Button>
      )}
    </div>
  )
}
