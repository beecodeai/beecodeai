import { Loader2 } from 'lucide-react'
import { useCallback, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { errorText } from '@/lib/sdk'
import { type LocalFileAccessState, localRuntime } from '@/services/local-runtime'
import { Card, Dot, Section } from './shared'

/**
 * 「文件访问」卡：让智能体读写手机共享存储里的文件。
 *
 * 状态词只有「未开启 / 已开启」：系统还能弹授权框时按钮是「开启」，系统不再弹框时只能去设置。
 * 原生内部有 granted / prompt / denied 三个值，只用来决定按钮走哪条路。
 */
export function FileAccessCard({
  state,
  onChanged,
}: {
  state: LocalFileAccessState
  onChanged: () => void
}) {
  const view = cardView(state)
  const [busy, setBusy] = useState(false)
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const run = useCallback(
    async (action: () => Promise<void>) => {
      if (busy) return
      setBusy(true)
      setError(null)
      try {
        await action()
      } catch (cause) {
        setError(errorText(cause))
      } finally {
        setBusy(false)
        onChanged()
      }
    },
    [busy, onChanged],
  )

  const openSettings = () => {
    void run(() => localRuntime.openAppSettings())
  }

  const request = () => {
    // 先关抽屉再弹系统框：两层叠在一起，返回键和焦点都会乱。
    setConfirmOpen(false)
    void run(() => localRuntime.requestFileAccess())
  }

  return (
    <>
      <Section title="文件访问">
        <Card>
          <div className="px-4 py-4">
            <div className="flex items-center gap-3">
              <span className="flex items-center gap-1.5">
                <Dot tone={view.tone} />
                <span className="text-[14px] leading-5 text-muted-foreground">{view.label}</span>
              </span>
              <div className="ml-auto shrink-0">
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() => (view.action === '开启' ? setConfirmOpen(true) : openSettings())}
                >
                  {busy ? <Loader2 className="size-4 animate-spin" /> : view.action}
                </Button>
              </div>
            </div>
            <p className="mt-1 text-[15px] leading-6 text-muted-foreground">{view.description}</p>
            {error ? <p className="mt-1 text-[14px] leading-5 text-destructive">{error}</p> : null}
          </div>
        </Card>
      </Section>

      <Drawer open={confirmOpen} onOpenChange={setConfirmOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle className="text-center text-xl leading-7">开启文件访问</DrawerTitle>
            <DrawerDescription className="mt-2 text-center text-[16px] leading-7">
              所有智能体都能读取、修改和删除手机里的文件。
            </DrawerDescription>
          </DrawerHeader>
          <div className="space-y-3 px-4 pb-5 pt-5">
            <Button
              variant="primary"
              size="lg"
              className="w-full"
              disabled={busy}
              onClick={request}
            >
              {busy ? <Loader2 className="size-4 animate-spin" /> : '开启'}
            </Button>
            <Button
              variant="secondary"
              size="lg"
              className="w-full"
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </Button>
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}

/** 三个授权状态对应到卡片上的状态词、按钮和一句话说明。 */
function cardView(state: LocalFileAccessState) {
  if (state === 'granted') {
    return {
      tone: 'ok' as const,
      label: '已开启',
      action: '查看设置' as const,
      description: '智能体可以读取、修改和删除手机里的照片、文档和下载的文件等。',
    }
  }
  if (state === 'denied') {
    return {
      tone: 'idle' as const,
      label: '未开启',
      action: '去设置' as const,
      description: '需要到系统设置里允许访问文件。',
    }
  }
  return {
    tone: 'idle' as const,
    label: '未开启',
    action: '开启' as const,
    description: '开启后，智能体可以读取、修改和删除手机里的照片、文档和下载的文件等。',
  }
}
