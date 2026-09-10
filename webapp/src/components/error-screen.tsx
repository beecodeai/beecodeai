/**
 * ErrorScreen — APP 错误界面
 *
 * 显示错误信息，提供重试和更换 Server 按钮。
 */

import { AlertCircle, RefreshCw, Wifi } from 'lucide-react'
import { Button } from '@/components/ui/button.js'

interface ErrorScreenProps {
  error: string
  onRetry: () => void
  onReconfigure?: () => void
}

export function ErrorScreen({ error, onRetry, onReconfigure }: ErrorScreenProps) {
  return (
    <div className="flex flex-col items-center justify-center h-full px-6 gap-6">
      {/* Error icon */}
      <div className="w-20 h-20 rounded-2xl bg-destructive/10 flex items-center justify-center">
        <AlertCircle size={36} className="text-destructive" />
      </div>

      {/* Title and error message */}
      <div className="text-center">
        <h1 className="text-xl font-bold text-foreground mb-2">连接失败</h1>
        <p className="text-sm text-muted-foreground max-w-sm">{error}</p>
      </div>

      {/* Action buttons */}
      <div className="flex flex-col gap-3 w-full max-w-sm">
        <Button variant="primary" size="lg" className="w-full" onClick={onRetry}>
          <RefreshCw size={16} className="mr-2" />
          重试
        </Button>

        {onReconfigure && (
          <Button variant="outline" size="lg" className="w-full" onClick={onReconfigure}>
            <Wifi size={16} className="mr-2" />
            更换 Server
          </Button>
        )}
      </div>
    </div>
  )
}
