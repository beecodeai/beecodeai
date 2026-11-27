import * as DialogPrimitive from '@radix-ui/react-dialog'
import { X } from 'lucide-react'
import { useCallback, useEffect, useRef, useState } from 'react'
import { Button, Input } from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'
import { type LocalAdbState, localRuntime } from '@/services/local-runtime'

/** 等配对服务出现的上限：超时不代表失败，给用户「重新查找」而不是一直转。 */
const SEARCH_TIMEOUT_MS = 30_000

const STEPS = [
  '在「设置 → 开发者选项」里打开「USB 调试」',
  '打开「无线调试」，点「使用配对码配对设备」',
  '把配对弹窗和这个页面分屏（或开小窗）',
]

type Phase = 'searching' | 'waiting' | 'pairing' | 'timeout'

interface DeviceControlSheetProps {
  open: boolean
  adb: { state: LocalAdbState; detail: string } | null
  onClose: () => void
}

/**
 * 设备控制的全屏对话框。
 *
 * 为什么要整页：配对码是输入框，bottom sheet 在键盘弹出后被压扁，按钮会跑到键盘下面。
 * 组件高度取 --app-height（键盘弹出时随可视视口变），输入框和「配对」始终在键盘上方。
 *
 * 发现是异步的：打开时 refreshAdb 一次，然后在对话框内每秒读一次状态，
 * 直到 waiting_pair（pairHost/pairPort 就绪）或 30 秒超时；不整页轮询。
 */
export function DeviceControlSheet({ open, adb, onClose }: DeviceControlSheetProps) {
  const [phase, setPhase] = useState<Phase>('searching')
  const [searchKey, setSearchKey] = useState(0)
  const [code, setCode] = useState('')
  const [pairError, setPairError] = useState('')
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEffect(() => {
    if (!open) return
    // 失败原因只在打开时清一次：配对失败后会重启查找，搜索重启不能把原因抹掉。
    setPairError('')
    return pushOverlayBackHandler(() => onCloseRef.current())
  }, [open])

  // biome-ignore lint/correctness/useExhaustiveDependencies: searchKey 只是重启这一轮查找的计数器，不参与计算。
  useEffect(() => {
    if (!open) return
    let cancelled = false
    let timer: ReturnType<typeof setTimeout> | null = null
    const startedAt = Date.now()
    setPhase('searching')
    setCode('')
    void localRuntime.refreshAdb().catch(() => undefined)
    const tick = () => {
      timer = null
      if (cancelled) return
      void localRuntime
        .status()
        .then((next) => {
          if (cancelled) return
          if (next.adb.state === 'connected') {
            onCloseRef.current()
            return
          }
          if (next.adb.state === 'waiting_pair') {
            setPhase('waiting')
            return
          }
          if (Date.now() - startedAt > SEARCH_TIMEOUT_MS) {
            setPhase('timeout')
            return
          }
          timer = setTimeout(tick, 1000)
        })
        .catch(() => {
          if (cancelled) return
          timer = setTimeout(tick, 1000)
        })
    }
    tick()
    return () => {
      cancelled = true
      if (timer) clearTimeout(timer)
    }
  }, [open, searchKey])

  // 从系统设置切回来：配对弹窗可能刚打开，重新找一次端口，别拿着旧状态让用户空等。
  useEffect(() => {
    if (!open) return
    const onVisible = () => {
      if (!document.hidden) setSearchKey((key) => key + 1)
    }
    document.addEventListener('visibilitychange', onVisible)
    return () => document.removeEventListener('visibilitychange', onVisible)
  }, [open])

  const pair = useCallback(() => {
    if (code.length !== 6 || phase !== 'waiting') return
    setPhase('pairing')
    setPairError('')
    void localRuntime
      .pairAdb(code)
      .then(async () => {
        const next = await localRuntime.status()
        if (next.adb.state === 'connected') {
          onCloseRef.current()
          return
        }
        setPairError(next.adb.detail || '配对失败，请重新打开配对弹窗')
        setSearchKey((key) => key + 1)
      })
      .catch((cause) => {
        setPairError(errorText(cause))
        setSearchKey((key) => key + 1)
      })
  }, [code, phase])

  const searching = phase === 'searching'
  const pairing = phase === 'pairing'
  const canPair = phase === 'waiting' && code.length === 6

  return (
    <DialogPrimitive.Root open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-background" />
        <DialogPrimitive.Content
          aria-describedby={undefined}
          className="fixed left-0 top-0 z-50 flex w-full flex-col overflow-hidden bg-background outline-none"
          style={{ height: 'var(--app-height)' }}
          onPointerDownOutside={(event) => event.preventDefault()}
          onInteractOutside={(event) => event.preventDefault()}
        >
          <header
            className="relative flex h-[52px] shrink-0 items-center justify-center border-b border-border px-3"
            style={{ marginTop: 'var(--safe-area-top)' }}
          >
            <Button
              variant="ghost"
              size="icon"
              className="absolute left-2 size-11"
              aria-label="关闭"
              onClick={onClose}
            >
              <X size={20} />
            </Button>
            <DialogPrimitive.Title className="truncate text-lg font-bold text-foreground">
              开启无线调试
            </DialogPrimitive.Title>
          </header>

          <div className="min-h-0 flex-1 overflow-auto px-5 pb-4">
            <p className="mt-4 text-[15px] leading-[25px] text-muted-foreground">
              开启后，智能体可以操作这台手机：截图、点按、安装应用。
            </p>
            <ol className="mt-3">
              {STEPS.map((step, index) => (
                <li key={step} className="mt-3 flex gap-3 text-[15px] leading-[25px]">
                  <span className="w-4 shrink-0 font-semibold text-muted-foreground/60">
                    {index + 1}
                  </span>
                  <span className="min-w-0 text-foreground">{step}</span>
                </li>
              ))}
            </ol>
            <Button
              variant="primary"
              size="lg"
              className="mt-6 w-full"
              onClick={() => {
                void localRuntime.openDeveloperSettings().catch(() => undefined)
              }}
            >
              去设置
            </Button>

            {/*
              配对组贴底：键盘弹出时 --app-height 变小，sticky 把它固定在可见区底部，
              输入框和「配对」不会被键盘挡住；键盘收起时按自然位置排在分隔条后面。
            */}
            <div className="-mx-5 mt-6 sticky bottom-0 bg-background">
              <div className="h-2 bg-muted" />
              <div className="px-5 pb-4 pt-4">
                <label
                  className="mb-3 block text-base font-medium text-foreground"
                  htmlFor="pair-code"
                >
                  6 位配对码
                </label>
                <Input
                  id="pair-code"
                  value={code}
                  onChange={(event) => setCode(event.target.value.replace(/\D/g, '').slice(0, 6))}
                  placeholder="从配对弹窗里读取"
                  inputMode="numeric"
                  autoComplete="off"
                  className="h-11"
                />
                {searching ? (
                  <p className="mt-2 text-sm text-muted-foreground">正在查找配对服务…</p>
                ) : null}
                {phase === 'timeout' ? (
                  <p className="mt-2 text-sm text-amber-600">
                    没发现配对服务，先点「使用配对码配对设备」
                  </p>
                ) : null}
                {pairError ? <p className="mt-2 text-sm text-destructive">{pairError}</p> : null}
                {phase === 'timeout' ? (
                  <Button
                    variant="secondary"
                    className="mt-3 w-full"
                    onClick={() => setSearchKey((key) => key + 1)}
                  >
                    重新查找
                  </Button>
                ) : null}
                <Button
                  variant="primary"
                  size="lg"
                  className="mt-4 w-full"
                  disabled={!canPair || pairing}
                  onClick={pair}
                >
                  {pairing ? '配对中…' : '配对'}
                </Button>
                {adb?.state === 'not_ready' ? (
                  <p className="mt-2 text-sm text-destructive">
                    先启动本机服务，运行环境就绪后才能配对。
                  </p>
                ) : null}
              </div>
            </div>
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  )
}
