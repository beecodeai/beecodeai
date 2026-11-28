/**
 * 电脑详情 — CodeBuddy 账号行 + 弹层。
 *
 * 行照「SSH 公钥」：图标 + 标题 + 右侧状态 + chevron，整行可点，行内没有按钮。
 * 弹层全部走 `components/ui/modal.tsx`：桌面居中对话框、手机底部抽屉；
 * content 场景靠 X / 遮罩 / 返回键关闭，只有 confirm 才有底部「取消」。
 */
import { ChevronRight, Loader2, UserRound } from 'lucide-react'
import { ErrorDetailModal } from '@/components/error-detail-modal'
import { Button } from '@/components/ui'
import { Modal } from '@/components/ui/modal'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'
import { useCodeBuddyLogin } from './use-codebuddy-login'

const CONFIRM_SHEETS = new Set(['account', 'logging-out', 'logout-failed'])

export function CodeBuddyAccountCard({
  computerId,
  login,
  onChanged,
}: {
  computerId: number
  login: NonNullable<RuntimeInfo['login']>
  onChanged: () => void
}) {
  const {
    sheet,
    secondsLeft,
    error,
    errorDetail,
    loggedIn,
    accountName,
    openSites,
    openAccount,
    chooseSite,
    openFailedDetail,
    backToFailed,
    regenerate,
    reopenLink,
    logout,
    close,
  } = useCodeBuddyLogin({ computerId, login, onChanged })

  const open = sheet !== 'none'
  const variant = CONFIRM_SHEETS.has(sheet) ? 'confirm' : 'content'
  const busy = sheet === 'generating' || sheet === 'checking' || sheet === 'logging-out'
  const accountLabel = accountName ?? '已登录'
  const isLogoutSheet = CONFIRM_SHEETS.has(sheet)

  const title = isLogoutSheet
    ? '退出 CodeBuddy 账号？'
    : sheet === 'failed-detail'
      ? '登录失败详情'
      : '登录 CodeBuddy'

  const description = isLogoutSheet
    ? `当前账号：${accountLabel}。退出后，使用 CodeBuddy 内置模型的智能体将无法运行，需要重新登录。`
    : sheet === 'sites'
      ? '登录后可以在这台电脑上使用 CodeBuddy 的内置模型。登录链接 1 分钟内有效，请在 1 分钟内完成。'
      : sheet === 'waiting'
        ? `请在浏览器完成登录，登录完成后会自动更新。登录链接 1 分钟内有效，剩余 ${secondsLeft} 秒。`
        : sheet === 'expired'
          ? '⚠ 登录链接已过期'
          : sheet === 'failed'
            ? `⚠ ${error ?? 'CodeBuddy 登录未完成，请重试'}`
            : undefined

  const footer =
    sheet === 'waiting' ? (
      <Button variant="outline" size="lg" onClick={reopenLink}>
        重新打开登录页面
      </Button>
    ) : sheet === 'expired' || sheet === 'failed' ? (
      <Button variant="primary" size="lg" onClick={regenerate}>
        重新生成链接
      </Button>
    ) : sheet === 'account' ? (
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
          aria-label="CodeBuddy 账号"
          onClick={loggedIn ? openAccount : openSites}
          className="flex w-full items-center gap-3 px-4 py-3.5 text-left transition-colors active:bg-muted/50"
        >
          <UserRound size={18} className="shrink-0 text-muted-foreground" />
          <span className="shrink-0 text-[15px] text-foreground">CodeBuddy 账号</span>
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
        open={open && sheet !== 'failed-detail'}
        onOpenChange={(next) => (!next ? close() : undefined)}
        variant={variant}
        busy={busy}
        className={sheet === 'sites' ? 'max-w-lg' : undefined}
        title={title}
        description={description}
        headerExtra={
          sheet === 'logout-failed' ? (
            <p className="mt-2 text-sm text-destructive">⚠ 退出失败，请重试</p>
          ) : undefined
        }
        footer={footer}
      >
        {sheet === 'sites' && (
          <div className="space-y-2">
            <Button
              variant="outline"
              size="lg"
              onClick={() => chooseSite('internal')}
              className="h-auto w-full flex-col items-start gap-0.5 py-3 whitespace-normal text-left"
            >
              <span className="text-[15px] font-medium">国内站</span>
              <span className="text-xs font-normal text-muted-foreground">
                使用 CodeBuddy 国内站账号登录
              </span>
            </Button>
            <Button
              variant="outline"
              size="lg"
              onClick={() => chooseSite('external')}
              className="h-auto w-full flex-col items-start gap-0.5 py-3 whitespace-normal text-left"
            >
              <span className="text-[15px] font-medium">国际站</span>
              <span className="text-xs font-normal text-muted-foreground">
                使用 CodeBuddy International 账号登录
              </span>
            </Button>
          </div>
        )}

        {sheet === 'generating' && (
          <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在生成登录链接…
          </p>
        )}

        {sheet === 'checking' && (
          <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在确认登录状态…
          </p>
        )}

        {sheet === 'expired' && (
          <p className="text-sm leading-6 text-muted-foreground">
            重新生成后会直接打开新的登录页面。
          </p>
        )}

        {sheet === 'failed' && (
          <button
            type="button"
            className="text-xs text-muted-foreground underline"
            onClick={openFailedDetail}
          >
            查看详情
          </button>
        )}

        {sheet === 'logging-out' && (
          <p className="flex items-center gap-2 text-sm leading-6 text-foreground">
            <Loader2 size={16} className="animate-spin" />
            正在退出…
          </p>
        )}
      </Modal>

      {/* 失败详情就地替换失败弹层：同一时刻只开一个弹层，关闭后回到页面。 */}
      <ErrorDetailModal
        open={sheet === 'failed-detail'}
        onClose={backToFailed}
        title="登录失败详情"
        description={error ?? 'CodeBuddy 登录未完成，请重试'}
        detail={errorDetail ?? ''}
        copyText={[
          '【艺爪编程 登录失败】',
          '软件: CodeBuddy (codebuddy)',
          `原因: ${error ?? 'CodeBuddy 登录未完成，请重试'}`,
          '— 详情 —',
          errorDetail ?? '没有捕获到输出',
        ].join('\n')}
      />
    </>
  )
}
