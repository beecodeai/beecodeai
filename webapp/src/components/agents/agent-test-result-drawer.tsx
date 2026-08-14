import { CheckCircle, XCircle } from 'lucide-react'
import { MarkdownRenderer } from '@/components/markdown/markdown-renderer'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import type { SelfTestResult } from '@/lib/sdk/index.js'

interface AgentTestResultDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  result: SelfTestResult | null
}

export function AgentTestResultDrawer({ open, onOpenChange, result }: AgentTestResultDrawerProps) {
  return (
    <Drawer open={open} onOpenChange={onOpenChange}>
      <DrawerContent>
        <DrawerHeader>
          <DrawerTitle>自检结果</DrawerTitle>
          <DrawerDescription className="sr-only">
            Managed Agent 自检的完整完成证据
          </DrawerDescription>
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
                {result.ok ? '自检通过' : '自检失败'}
              </span>
              <span className="text-sm text-muted-foreground">
                ({(result.durationMs / 1000).toFixed(1)}s)
              </span>
            </div>

            {result.ok && (
              <div className="grid grid-cols-2 gap-2 text-xs">
                {[
                  ['评论已观察', result.commentObserved],
                  ['Turn 已完成', result.turnCompleted],
                  ['Terminal 已关闭', result.terminalClosed],
                  ['状态已确认', result.statusAcked],
                  ['Relay 已释放', result.relayDrained],
                  ['Daemon 已清理', result.daemonCleaned],
                  ['隐藏记录已删除', result.hiddenRecordsDeleted],
                ].map(([label, complete]) => (
                  <div
                    key={String(label)}
                    className="flex items-center gap-1.5 rounded-md bg-muted px-2 py-1.5"
                  >
                    {complete === true ? (
                      <CheckCircle size={14} className="text-green-500" />
                    ) : (
                      <XCircle size={14} className="text-destructive" />
                    )}
                    <span>{label}</span>
                  </div>
                ))}
              </div>
            )}

            {'agentComment' in result && result.agentComment && (
              <div className="rounded-lg border border-border bg-muted/30 p-3 max-h-80 overflow-auto">
                <MarkdownRenderer content={result.agentComment} />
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
