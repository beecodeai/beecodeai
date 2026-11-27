import { AlertTriangle, Check, CheckCircle2, Copy, Loader2 } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { Button } from '@/components/ui'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import {
  type LocalBackupPhase,
  type LocalBackupResult,
  type LocalBackupStatus,
  localRuntime,
} from '@/services/local-runtime'

/**
 * 本机页的「数据备份」：卸载 App 会连本机数据一起删掉，所以给一个一键导出。
 *
 * 产品只做导出，不做恢复；备份文件存到手机公共下载目录，App 内不读回。
 * 导出期间本机服务是 idle，页面按 backupStatus 决定显示进度而不是启动页。
 */

/** 本次导出是否由用户发起：WebView 被重建后靠它把完成结果接回来。 */
export const BACKUP_ACTIVE_FLAG = 'beecodeai.backup.active'

const STEPS: { phase: LocalBackupPhase; label: string }[] = [
  { phase: 'stopping', label: '停止服务' },
  { phase: 'dumping', label: '打包数据' },
  { phase: 'writing', label: '写入文件' },
  { phase: 'restoring', label: '恢复服务' },
]

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 MB'
  if (bytes >= 1024 * 1024 * 1024) return (bytes / (1024 * 1024 * 1024)).toFixed(1) + ' GB'
  if (bytes >= 1024 * 1024) return Math.round(bytes / (1024 * 1024)) + ' MB'
  return Math.max(1, Math.round(bytes / 1024)) + ' KB'
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause === 'object' && cause !== null && 'code' in cause) {
    const code = (cause as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

export function DataBackupCard({ onExport }: { onExport: () => void }) {
  return (
    <div className="divide-y divide-border/50 overflow-hidden rounded-2xl border border-border/60 bg-background">
      <div className="flex items-start gap-2 bg-amber-500/10 px-4 py-3 text-[14px] leading-5 text-amber-800">
        <AlertTriangle size={16} className="mt-0.5 shrink-0" />
        <span>卸载 App 或清除数据会删除本机数据，建议定期备份。</span>
      </div>
      <div className="flex items-center gap-3 px-4 py-3.5">
        <div className="min-w-0 flex-1">
          <p className="text-[17px] leading-6 text-foreground">导出备份</p>
          <p className="mt-0.5 text-[14px] leading-5 text-muted-foreground">
            保存到手机的「下载」目录
          </p>
        </div>
        <Button variant="secondary" onClick={onExport}>
          导出
        </Button>
      </div>
      <p className="px-4 pb-3.5 text-[13px] leading-[19px] text-muted-foreground">
        备份会加密保存，恢复时需要密码。
      </p>
    </div>
  )
}

/** 启动页的一次性提示：上次导出被打断/服务没起来时告诉用户有没有备份。 */
export function StartupBackupNotice({ lastResult }: { lastResult: LocalBackupResult | null }) {
  if (!lastResult || lastResult === 'completed') return null
  const saved = lastResult === 'saved_service_down'
  return (
    <div className="mt-6 flex w-full max-w-[310px] items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2.5 text-left text-[14px] leading-5 text-amber-800">
      <AlertTriangle size={16} className="mt-0.5 shrink-0" />
      <span>
        {saved
          ? '上次导出已完成，但本机服务没有启动。备份在「下载/BeecodeAI」。请点「启动服务」。'
          : '上次导出中断，没有生成备份。请重新启动后再试。'}
      </span>
    </div>
  )
}

type View = 'form' | 'progress' | 'done' | 'failed'

export function DataBackupDialog({
  open,
  onClose,
  status,
  refresh,
}: {
  open: boolean
  onClose: () => void
  status: LocalBackupStatus | null
  refresh: () => Promise<boolean>
}) {
  const [view, setView] = useState<View>('form')
  const [password, setPassword] = useState('')
  const [confirm, setConfirm] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [permissionDenied, setPermissionDenied] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [cancelling, setCancelling] = useState(false)
  const [confirmCancel, setConfirmCancel] = useState(false)
  const { copy, copied } = useClipboard()
  /** 本次打开是否已经进入过导出：上一次的完成结果不要在本页重开后自动弹出来。 */
  const activeRef = useRef(false)
  const openedRef = useRef(false)

  // 原生状态是唯一真源：进程被杀后重开、切后台回来都按它接回。
  useEffect(() => {
    if (!open || !status) return
    if (status.state === 'running') {
      activeRef.current = true
      setView('progress')
      setCancelling(false)
      return
    }
    if (!activeRef.current) return
    if (status.state === 'done') {
      setView('done')
      return
    }
    if (status.state === 'cancelled') {
      toast.success('已取消导出')
      onClose()
      void refresh()
      return
    }
    if (status.state === 'failed') {
      setView(status.lastResult === 'saved_service_down' ? 'done' : 'failed')
    }
  }, [open, status, onClose, refresh])

  // 打开时落位：导出中接回进度，其余回表单（旧结果只在启动页提示）。
  useEffect(() => {
    if (!open) {
      openedRef.current = false
      return
    }
    if (openedRef.current) return
    openedRef.current = true
    setError(null)
    setPermissionDenied(false)
    setConfirmCancel(false)
    setCancelling(false)
    const resumed = localStorage.getItem(BACKUP_ACTIVE_FLAG) === '1'
    if (status?.state === 'running') {
      activeRef.current = true
      setView('progress')
    } else if (resumed && status?.state === 'done') {
      activeRef.current = true
      setView('done')
    } else if (resumed && status?.state === 'failed') {
      activeRef.current = true
      setView(status.lastResult === 'saved_service_down' ? 'done' : 'failed')
    } else {
      activeRef.current = false
      setView('form')
    }
  }, [open, status])

  // 系统返回键和底部动作一致：表单关闭、进度弹取消确认、结果关闭。
  useEffect(() => {
    if (!open) return
    return pushOverlayBackHandler(() => {
      if (view === 'progress') {
        if (!cancelling) setConfirmCancel(true)
        return
      }
      onClose()
    })
  }, [open, view, cancelling, onClose])

  const close = useCallback(() => {
    if (view === 'progress' && !cancelling) {
      setConfirmCancel(true)
      return
    }
    onClose()
  }, [view, cancelling, onClose])

  const start = useCallback(async () => {
    if (submitting) return
    if (password.length < 8) {
      setError('备份密码至少 8 位。')
      return
    }
    if (password !== confirm) {
      setError('两次输入的密码不一致。')
      return
    }
    setSubmitting(true)
    setError(null)
    try {
      await localRuntime.backupExport(password)
      localStorage.setItem(BACKUP_ACTIVE_FLAG, '1')
      activeRef.current = true
      setPassword('')
      setConfirm('')
      setView('progress')
    } catch (cause) {
      if (errorCode(cause) === 'BACKUP_PERMISSION_DENIED') {
        setPermissionDenied(true)
        setError(null)
      } else {
        setError(errorText(cause))
      }
    } finally {
      setSubmitting(false)
    }
  }, [submitting, password, confirm])

  const cancelExport = useCallback(async () => {
    setConfirmCancel(false)
    setCancelling(true)
    try {
      await localRuntime.backupCancel()
    } catch (cause) {
      setError(errorText(cause))
      setCancelling(false)
    }
  }, [])

  const savedDown = status?.lastResult === 'saved_service_down'
  const displayPath = status?.displayPath ?? null
  const phaseIndex = status?.phase ? STEPS.findIndex((step) => step.phase === status.phase) : 0
  const processed = status?.progress.processed ?? 0
  const total = status?.progress.total ?? 0
  const ratio = total > 0 ? Math.min(1, processed / total) : 0

  return (
    <>
      {open ? (
        <div className="fixed inset-0 z-50 flex flex-col bg-background">
          <header
            className="relative flex h-[52px] shrink-0 items-center justify-center border-b border-border/70 px-4"
            style={{ marginTop: 'var(--safe-area-top)' }}
          >
            <h1 className="text-[17px] font-semibold text-foreground">导出备份</h1>
          </header>

          {view === 'form' ? (
            <>
              <div className="flex-1 space-y-4 overflow-auto px-4 py-4">
                <p className="text-[14px] leading-[21px] text-muted-foreground">
                  备份包含任务、附件、会话记录和凭证；文件会加密保存，不包含代码工作区。
                </p>
                <div>
                  <label
                    className="mb-1.5 block text-[14px] leading-5 text-foreground"
                    htmlFor="backup-password"
                  >
                    备份密码
                  </label>
                  <Input
                    id="backup-password"
                    type="password"
                    autoComplete="new-password"
                    placeholder="至少 8 位"
                    value={password}
                    onChange={(event) => setPassword(event.target.value)}
                  />
                </div>
                <div>
                  <label
                    className="mb-1.5 block text-[14px] leading-5 text-foreground"
                    htmlFor="backup-confirm"
                  >
                    确认密码
                  </label>
                  <Input
                    id="backup-confirm"
                    type="password"
                    autoComplete="new-password"
                    placeholder="再输入一次"
                    value={confirm}
                    onChange={(event) => setConfirm(event.target.value)}
                  />
                  <p className="mt-1.5 text-[13px] leading-[19px] text-muted-foreground">
                    恢复备份时需要输入。密码不会保存，忘记后无法恢复。
                  </p>
                </div>
                <div>
                  <p className="mb-1.5 text-[13px] leading-[19px] text-muted-foreground">保存到</p>
                  <div className="rounded-[10px] bg-muted px-3 py-2.5 font-mono text-[12px] leading-[18px] text-foreground">
                    <span className="text-scroll block">下载/BeecodeAI/</span>
                  </div>
                </div>
                <div className="rounded-[10px] bg-muted px-3 py-2.5 text-[13px] leading-[19px] text-muted-foreground">
                  导出会停止本机服务，正在运行的任务会被中断。
                </div>
                {permissionDenied ? (
                  <div className="rounded-xl bg-destructive/10 px-3 py-2.5 text-[13px] leading-[19px] text-destructive">
                    <p>没有存储权限，无法保存备份。请允许「存储」权限后重试。</p>
                    <Button
                      variant="secondary"
                      className="mt-2"
                      onClick={() => void localRuntime.openAppSettings()}
                    >
                      去设置
                    </Button>
                  </div>
                ) : null}
                {error ? (
                  <p className="rounded-xl bg-destructive/10 px-3 py-2.5 text-[13px] leading-[19px] text-destructive">
                    {error}
                  </p>
                ) : null}
              </div>
              <div className="flex shrink-0 gap-2.5 border-t border-border/70 px-4 pb-[calc(16px+var(--safe-area-bottom))] pt-3">
                <Button
                  variant="secondary"
                  size="lg"
                  className="flex-1"
                  disabled={submitting}
                  onClick={close}
                >
                  取消
                </Button>
                <Button
                  variant="primary"
                  size="lg"
                  className="flex-1"
                  disabled={submitting}
                  onClick={() => void start()}
                >
                  {submitting ? <Loader2 className="size-4 animate-spin" /> : '开始导出'}
                </Button>
              </div>
            </>
          ) : null}

          {view === 'progress' ? (
            <>
              <div className="flex-1 overflow-auto px-4 py-4">
                <ol className="space-y-1">
                  {STEPS.map((step, index) => {
                    const done = phaseIndex > index
                    const active = phaseIndex === index
                    return (
                      <li key={step.phase} className="flex items-center gap-2.5 py-1.5">
                        {done ? (
                          <CheckCircle2 size={20} className="shrink-0 text-success" />
                        ) : active ? (
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-full border-2 border-primary">
                            <span className="size-1.5 rounded-full bg-primary" />
                          </span>
                        ) : (
                          <span className="flex size-5 shrink-0 items-center justify-center rounded-full border-[1.5px] border-border text-[11px] text-muted-foreground">
                            {index + 1}
                          </span>
                        )}
                        <span
                          className={
                            active
                              ? 'text-[15px] font-semibold leading-[22px] text-foreground'
                              : done
                                ? 'text-[15px] leading-[22px] text-foreground'
                                : 'text-[15px] leading-[22px] text-muted-foreground'
                          }
                        >
                          {step.label}
                        </span>
                      </li>
                    )
                  })}
                </ol>
                <div className="mt-5 h-1.5 overflow-hidden rounded-full bg-muted">
                  <div
                    className="h-full rounded-full bg-primary transition-all"
                    style={{ width: Math.round(ratio * 100) + '%' }}
                  />
                </div>
                <p className="mt-2 text-[13px] leading-[19px] text-muted-foreground">
                  已处理 {formatSize(Math.min(processed, total))} / {formatSize(total)}
                </p>
                <div className="mt-4 rounded-[10px] bg-muted px-3 py-2.5 text-[13px] leading-[19px] text-muted-foreground">
                  导出期间其他设备暂时连不上。请保持 App 在前台。
                </div>
              </div>
              <div className="shrink-0 border-t border-border/70 px-4 pb-[calc(16px+var(--safe-area-bottom))] pt-3">
                <Button
                  variant="secondary"
                  size="lg"
                  className="w-full"
                  disabled={cancelling || status?.phase === 'restoring'}
                  onClick={() => setConfirmCancel(true)}
                >
                  {cancelling ? '正在取消…' : '取消导出'}
                </Button>
                <p className="mt-2 text-center text-[13px] leading-[19px] text-muted-foreground">
                  写入完成后不可取消；取消会删除半成品并恢复服务。
                </p>
              </div>
            </>
          ) : null}

          {view === 'done' ? (
            <>
              <div className="flex-1 overflow-auto px-4 py-4">
                <div className="flex flex-col items-center pt-5 text-center">
                  <span className="flex size-16 items-center justify-center rounded-full bg-success/10 text-success">
                    <Check size={30} strokeWidth={2.4} />
                  </span>
                  <h2 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">
                    备份已保存
                  </h2>
                </div>
                {savedDown ? (
                  <div className="mt-4 flex items-start gap-2 rounded-xl bg-amber-500/10 px-3 py-2.5 text-[14px] leading-5 text-amber-800">
                    <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                    <span>备份已保存，但本机服务没有启动。请到启动页启动服务。</span>
                  </div>
                ) : null}
                <ul className="mt-5 space-y-1">
                  {STEPS.map((step) => {
                    // 文件写完了但服务没起来：恢复服务这一步没有完成，不能跟着全绿。
                    const pending = savedDown && step.phase === 'restoring'
                    return (
                      <li key={step.phase} className="flex items-center gap-2.5 py-1">
                        {pending ? (
                          <AlertTriangle size={18} className="shrink-0 text-amber-600" />
                        ) : (
                          <CheckCircle2 size={18} className="shrink-0 text-success" />
                        )}
                        <span className="text-[14px] leading-[21px] text-foreground">
                          {pending ? step.label + ' · 未启动' : step.label}
                        </span>
                      </li>
                    )
                  })}
                </ul>
                <div className="mt-5">
                  <p className="mb-1.5 text-[13px] leading-[19px] text-muted-foreground">
                    文件位置
                  </p>
                  <div className="flex items-center gap-2 rounded-[10px] bg-muted px-3 py-2.5">
                    <span className="text-scroll min-w-0 flex-1 font-mono text-[12px] leading-[18px] text-foreground">
                      {displayPath ?? '下载/BeecodeAI/'}
                    </span>
                    <button
                      type="button"
                      aria-label="复制完整路径"
                      className="flex size-9 shrink-0 items-center justify-center rounded-md text-primary"
                      onClick={() => {
                        void copy(displayPath ?? '下载/BeecodeAI/').then(() =>
                          toast.success('已复制'),
                        )
                      }}
                    >
                      {copied ? <Check size={18} /> : <Copy size={18} />}
                    </button>
                  </div>
                  <p className="mt-1.5 text-[13px] leading-[19px] text-muted-foreground">
                    点右侧图标复制完整路径。
                  </p>
                </div>
                <div className="mt-4 space-y-2 text-[14px] leading-[22px] text-muted-foreground">
                  <p>
                    文件在手机的「下载」目录，卸载 App
                    不会删除。需要存到电脑或网盘时，用文件管理器或网盘 App 上传。
                  </p>
                  <p>请记住备份密码；恢复备份时需要它。</p>
                </div>
              </div>
              <div className="shrink-0 border-t border-border/70 px-4 pb-[calc(16px+var(--safe-area-bottom))] pt-3">
                <Button variant="primary" size="lg" className="w-full" onClick={onClose}>
                  完成
                </Button>
              </div>
            </>
          ) : null}

          {view === 'failed' ? (
            <>
              <div className="flex-1 overflow-auto px-4 py-4">
                <div className="flex flex-col items-center pt-5 text-center">
                  <span className="flex size-16 items-center justify-center rounded-full bg-destructive/10 text-destructive">
                    <AlertTriangle size={30} />
                  </span>
                  <h2 className="mt-4 text-[22px] font-bold leading-[31px] text-foreground">
                    导出失败
                  </h2>
                  <p className="mt-3 max-w-[320px] text-[14px] leading-[22px] text-muted-foreground">
                    {status?.error ?? error ?? '导出时出现异常'}
                  </p>
                </div>
              </div>
              <div className="shrink-0 space-y-2.5 border-t border-border/70 px-4 pb-[calc(16px+var(--safe-area-bottom))] pt-3">
                <Button
                  variant="primary"
                  size="lg"
                  className="w-full"
                  onClick={() => {
                    setPassword('')
                    setConfirm('')
                    setError(null)
                    setPermissionDenied(false)
                    setView('form')
                  }}
                >
                  重试
                </Button>
                <Button variant="secondary" size="lg" className="w-full" onClick={onClose}>
                  关闭
                </Button>
              </div>
            </>
          ) : null}
        </div>
      ) : null}

      <Dialog open={confirmCancel} onOpenChange={setConfirmCancel}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>取消导出？</DialogTitle>
            <DialogDescription className="mt-2">
              取消会删除未写完的半成品，服务会自动恢复。
            </DialogDescription>
          </DialogHeader>
          <DialogFooter className="mt-6 gap-2.5 sm:flex-row">
            <Button variant="secondary" className="flex-1" onClick={() => setConfirmCancel(false)}>
              继续导出
            </Button>
            <Button variant="destructive" className="flex-1" onClick={() => void cancelExport()}>
              取消导出
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
