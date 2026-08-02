import { CheckCircle, XCircle } from 'lucide-react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui'
import type { MessageDeliveryTestResult, SelfTestResult } from '@/lib/sdk/index.js'

interface AgentTestResultDrawerProps {
  external: boolean
  open: boolean
  onOpenChange: (open: boolean) => void
  result: SelfTestResult | MessageDeliveryTestResult | null
}

export function AgentTestResultDrawer({
  external,
  open,
  onOpenChange,
  result,
}: AgentTestResultDrawerProps) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>{external ? '测试发送结果' : '自检结果'}</DrawerTitle>
        </DrawerHeader>
        {result && (
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 pb-4">
            <div className="flex items-center gap-2">
              {result.ok ? (
                <CheckCircle size={20} className="text-green-500" />
              ) : (
                <XCircle size={20} className="text-destructive" />
              )}
              <span
                className={
                  result.ok ? 'text-green-600 font-medium' : 'text-destructive font-medium'
                }
              >
                {result.ok
                  ? external
                    ? '测试发送成功'
                    : '自检通过'
                  : external
                    ? '测试发送失败'
                    : '自检失败'}
              </span>
              <span className="text-sm text-muted-foreground">
                ({(result.duration_ms / 1000).toFixed(1)}s)
              </span>
            </div>

            {'agent_comment' in result && result.agent_comment && (
              <div className="rounded-lg border border-border bg-muted/30 p-3 max-h-80 overflow-auto">
                <MarkdownRenderer content={result.agent_comment} />
              </div>
            )}
            {result.error && (
              <div className="rounded-lg bg-destructive/10 text-destructive text-sm p-3">
                {result.error}
              </div>
            )}
          </div>
        )}
      </DrawerContent>
    </Drawer>
  )
}
