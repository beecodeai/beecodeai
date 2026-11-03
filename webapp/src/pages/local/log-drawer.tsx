import { useEffect, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { errorText } from '@/lib/sdk'
import { localRuntime } from '@/services/local-runtime'

/** 运行环境日志：最近 300 行，可一键复制给技术支持。 */
export function LogDrawer({
  open,
  onOpenChange,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const [text, setText] = useState('')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const { copy, copied } = useClipboard()

  useEffect(() => {
    if (!open) return
    let cancelled = false
    setLoading(true)
    setError(null)
    void localRuntime
      .readLog()
      .then((result) => {
        if (!cancelled) setText(result.text)
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [open])

  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent className="max-h-[85vh]">
        <DrawerHeader className="text-left">
          <DrawerTitle>运行日志</DrawerTitle>
        </DrawerHeader>
        <div className="min-h-0 flex-1 overflow-hidden px-4 py-3">
          {loading ? (
            <p className="text-sm text-muted-foreground">读取中…</p>
          ) : error ? (
            <p className="text-sm text-destructive">{error}</p>
          ) : (
            <pre className="h-[52vh] overflow-auto whitespace-pre rounded-lg bg-muted p-3 font-mono text-xs leading-5 text-foreground">
              {text || '暂无日志'}
            </pre>
          )}
        </div>
        <DrawerFooter>
          <Button variant="secondary" disabled={loading || !text} onClick={() => void copy(text)}>
            {copied ? '已复制' : '复制日志'}
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
