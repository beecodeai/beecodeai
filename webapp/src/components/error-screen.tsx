/**
 * ErrorScreen — APP 错误界面
 *
 * 远程服务器连不上：重试 + 第二动作（服务器版去本机页面；标准版更换服务器）。
 */

import { AlertCircle, Monitor, RefreshCw, Wifi } from 'lucide-react'
import { Button } from '@/components/ui/button.js'

interface ErrorScreenProps {
  /** 原始错误只进日志；界面固定说人话。 */
  error?: string
  onRetry: () => void
  secondaryLabel?: string
  secondaryIcon?: 'monitor' | 'server'
  onSecondary?: () => void
}

export function ErrorScreen({
  onRetry,
  secondaryLabel,
  secondaryIcon = 'server',
  onSecondary,
}: ErrorScreenProps) {
  const Icon = secondaryIcon === 'monitor' ? Monitor : Wifi
  return (
    <div className="flex flex-col items-center justify-center h-full px-6 gap-6">
      <div className="w-20 h-20 rounded-2xl bg-destructive/10 flex items-center justify-center">
        <AlertCircle size={36} className="text-destructive" />
      </div>

      <div className="text-center">
        <h1 className="text-xl font-bold text-foreground mb-2">连接失败</h1>
        <p className="text-sm text-muted-foreground max-w-sm">连不上这台服务器。</p>
      </div>

      <div className="flex flex-col gap-3 w-full max-w-sm">
        <Button variant="primary" size="lg" className="w-full" onClick={onRetry}>
          <RefreshCw size={16} className="mr-2" />
          重试
        </Button>

        {onSecondary && secondaryLabel ? (
          <Button variant="secondary" size="lg" className="w-full" onClick={onSecondary}>
            <Icon size={16} className="mr-2" />
            {secondaryLabel}
          </Button>
        ) : null}
      </div>
    </div>
  )
}
