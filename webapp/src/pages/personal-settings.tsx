import { Check, ChevronRight, Copy, LockKeyhole, LogOut, Puzzle, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { useAppRuntime } from '@/app/app-controller'
import { PageHeader } from '@/components/page-header'
import { PageLayout } from '@/components/page-layout'
import { Button } from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { getServerUrl } from '@/services/agent-client'
import { hasLocalRuntime } from '@/services/local-runtime'
import { isTauri } from '@/utils/platform'

export function PersonalSettings() {
  const runtime = useAppRuntime()
  const navigate = useNavigate()
  const { copy, copied } = useClipboard()
  const [serverUrl] = useState(() => getServerUrl())
  const [changingServer, setChangingServer] = useState(false)
  const [changeServerError, setChangeServerError] = useState<string | null>(null)
  // 手机服务端版的「当前服务器 / 更换服务器」统一收到「我的 → 本机」；
  // 标准版没有本机入口，这两处必须保留，否则没法换服务器。
  const local = hasLocalRuntime()

  return (
    <PageLayout className="bg-muted">
      <PageHeader title="个人设置" backButton="/home?tab=profile" backButtonReplace />
      <main
        className="flex-1 overflow-auto"
        style={{ paddingBottom: 'calc(1rem + var(--safe-area-bottom))' }}
      >
        <div className="bg-background divide-y divide-border">
          <InfoRow label="名称" value={runtime.user?.displayName ?? ''} />
          <InfoRow label="账号" value={runtime.user?.account ?? ''} />
          <ActionRow
            icon={LockKeyhole}
            label="修改密码"
            onClick={() => navigate('/account/change-password')}
          />
          <ActionRow icon={Puzzle} label="程序令牌" onClick={() => navigate('/program-tokens')} />
          <ActionRow
            icon={LogOut}
            label="退出登录"
            destructive
            showArrow={false}
            onClick={() => void runtime.logout()}
          />
        </div>

        {!isTauri() && !local && (
          <section className="mt-2 bg-background px-4 py-4" aria-labelledby="current-server-label">
            <div className="flex items-start gap-3">
              <div className="min-w-0 flex-1">
                <h2 id="current-server-label" className="text-sm text-muted-foreground">
                  当前服务器
                </h2>
                <output className="mt-2 block break-all font-mono text-sm leading-6 text-foreground">
                  {serverUrl ?? '未设置'}
                </output>
              </div>
              {serverUrl && (
                <Button variant="outline" size="sm" onClick={() => void copy(serverUrl)}>
                  {copied ? (
                    <Check size={16} className="mr-1.5" />
                  ) : (
                    <Copy size={16} className="mr-1.5" />
                  )}
                  {copied ? '已复制' : '复制'}
                </Button>
              )}
            </div>
          </section>
        )}

        {!isTauri() && !local ? (
          <div className="mt-4 bg-background">
            <ActionRow
              icon={RefreshCw}
              label={changingServer ? '更换中…' : '更换服务器'}
              onClick={() => {
                if (changingServer) return
                setChangingServer(true)
                setChangeServerError(null)
                void runtime
                  .changeServer()
                  .then(() => navigate('/home'))
                  .catch((cause: unknown) => {
                    setChangeServerError(errorText(cause))
                    setChangingServer(false)
                  })
              }}
            />
            {changeServerError ? (
              <p role="alert" className="px-4 pb-3 text-sm text-destructive">
                {changeServerError}
              </p>
            ) : null}
          </div>
        ) : null}
      </main>
    </PageLayout>
  )
}

function InfoRow({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex min-h-[52px] items-center justify-between gap-4 px-4 py-3">
      <span className="text-[17px] text-foreground">{label}</span>
      <span className="min-w-0 text-scroll text-sm text-muted-foreground">{value}</span>
    </div>
  )
}

function ActionRow({
  icon: Icon,
  label,
  destructive = false,
  showArrow = true,
  onClick,
}: {
  icon: React.ElementType
  label: string
  destructive?: boolean
  showArrow?: boolean
  onClick(): void
}) {
  return (
    <div
      role="button"
      aria-label={label}
      tabIndex={0}
      onClick={onClick}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onClick()
        }
      }}
      className="flex min-h-[52px] cursor-pointer items-center justify-between px-4 py-3 text-left transition-colors active:bg-muted"
    >
      <div className="flex items-center gap-3">
        <Icon size={20} className={destructive ? 'text-destructive' : 'text-muted-foreground'} />
        <span className={`text-[17px] ${destructive ? 'text-destructive' : 'text-foreground'}`}>
          {label}
        </span>
      </div>
      {showArrow && <ChevronRight size={18} className="text-muted-foreground/50" />}
    </div>
  )
}
