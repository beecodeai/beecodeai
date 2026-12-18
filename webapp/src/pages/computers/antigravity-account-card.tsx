/**
 * 电脑详情 — Google Antigravity 账号行 + 弹层。
 *
 * 行照 CodeBuddy 账号行：图标 + 标题 + 右侧状态 + chevron，整行可点。
 * 未登录点行打开登录弹层；已登录点行进退出确认。
 */
import { ChevronRight, Loader2, UserRound } from 'lucide-react'
import { AntigravityLoginModal } from '@/components/antigravity-login-modal'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { useAntigravityLogin } from './use-antigravity-login'

const CONFIRM_SHEETS = new Set(['account', 'logging-out', 'logout-failed'])

export function AntigravityAccountCard({
  computerId,
  login,
  onChanged,
}: {
  computerId: number
  login: NonNullable<RuntimeInfo['login']>
  onChanged: () => void
}) {
  const { sheet, loggedIn, accountName, openLogin, openAccount, loginSucceeded, logout, close } =
    useAntigravityLogin({ computerId, login, onChanged })

  const logoutOpen = CONFIRM_SHEETS.has(sheet)
  const accountLabel = accountName ?? '已登录'

  const footer =
    sheet === 'account' ? (
      <>
        <Button variant="destructive" size="lg" onClick={logout}>
          退出登录
        </Button>
        <Button variant="outline" size="lg" onClick={close}>
          取消
        </Button>
      </>
    ) : sheet === 'logout-failed' ? (
      <>
        <Button variant="destructive" size="lg" onClick={logout}>
          重试
        </Button>
        <Button variant="outline" size="lg" onClick={close}>
          取消
        </Button>
      </>
    ) : sheet === 'logging-out' ? (
      <>
        <Button variant="destructive" size="lg" disabled>
          退出登录
        </Button>
        <Button variant="outline" size="lg" disabled>
          取消
        </Button>
      </>
    ) : undefined

  return (
    <>
      <section className="rounded-2xl bg-background shadow-sm">
        <button
          type="button"
          aria-label="Google Antigravity 账号"
          onClick={loggedIn ? openAccount : openLogin}
          className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50"
        >
          <UserRound size={18} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-[15px] text-foreground">Google Antigravity 账号</span>
          <span className="ml-auto flex min-w-0 items-center gap-1.5 text-[13px] text-muted-foreground">
            {loggedIn ? (
              <>
                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500" />
                <span className="truncate">已登录 · {accountLabel}</span>
              </>
            ) : (
              <span className="truncate">未登录</span>
            )}
          </span>
          <ChevronRight size={18} className="shrink-0 text-muted-foreground/50" />
        </button>
      </section>

      <Modal
        open={logoutOpen}
        onOpenChange={(next) => (next ? undefined : close())}
        variant="confirm"
        busy={sheet === 'logging-out'}
        title="退出 Google Antigravity 账号？"
        description={`当前账号：${accountLabel}。退出后，使用 Google Antigravity 内置模型的智能体将无法运行，需要重新登录。`}
        headerExtra={
          sheet === 'logout-failed' ? (
            <p className="mt-2 text-sm text-destructive">⚠ 退出失败，请重试</p>
          ) : undefined
        }
        footer={footer}
      >
        {sheet === 'logging-out' && (
          <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在退出…
          </p>
        )}
      </Modal>

      <AntigravityLoginModal
        open={sheet === 'login'}
        onOpenChange={(next) => (next ? openLogin() : close())}
        computerId={computerId}
        onSucceeded={loginSucceeded}
      />
    </>
  )
}
