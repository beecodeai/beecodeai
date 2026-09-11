import { CheckCircle } from 'lucide-react'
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
              <CheckCircle size={20} className="text-green-500" />
              <span className="text-green-600 font-medium">自检通过</span>
              <span className="text-sm text-muted-foreground">
                ({(result.durationMs / 1000).toFixed(1)}s)
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2 text-xs">
              {[
                '评论已观察',
                'Turn 已完成',
                'Terminal 已关闭',
                '状态已确认',
                'Relay 已释放',
                'Daemon 已清理',
                '隐藏记录已删除',
              ].map((label) => (
                <div
                  key={label}
                  className="flex items-center gap-1.5 rounded-md bg-muted px-2 py-1.5"
                >
                  <CheckCircle size={14} className="text-green-500" />
                  <span>{label}</span>
                </div>
              ))}
            </div>

            <div className="rounded-lg border border-border bg-muted/30 p-3 max-h-80 overflow-auto">
              <MarkdownRenderer content={result.agentComment} />
            </div>
          </div>
        )}
      </DrawerContent>
    </Drawer>
  )
}
