/**
 * 电脑详情 — 运行环境区块
 *
 * 展示各 Runtime 的可用状态；daemon 下发的英文 unavailableReason
 * 必须先经 runtimeAvailabilityText 人话化，不得原样透出。
 */

import { Loader2, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui'
import type { RuntimeInfo } from '@/lib/schemas/computer-capabilities'

/** 把 daemon 的 unavailableReason 归类为人话；未知原因不透出原文 */
export function runtimeAvailabilityText(info: RuntimeInfo): string {
  if (info.availability === 'available') {
    return info.version ? `v${info.version}` : '可用'
  }
  const reason = info.unavailableReason ?? ''
  if (reason.includes('not installed')) return '未安装'
  if (reason.includes('not included in this build')) return '此版本未包含'
  return '暂不可用'
}

export function RuntimeSection({
  runtimeInfos,
  loading,
  error,
  onRetry,
}: {
  runtimeInfos: RuntimeInfo[]
  loading: boolean
  error: string | null
  onRetry(): void
}) {
  return (
    <section>
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-sm font-medium text-muted-foreground">运行环境</h2>
        <Button
          variant="ghost"
          size="sm"
          aria-label="重试 Runtime 信息"
          disabled={loading}
          onClick={onRetry}
        >
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </Button>
      </div>
      <div className="px-4 pb-3">
        {error && <p className="mb-2 text-sm text-destructive">{error}</p>}
        {loading && runtimeInfos.length === 0 ? (
          <p className="text-sm text-muted-foreground">正在读取…</p>
        ) : runtimeInfos.length === 0 ? (
          <p className="text-sm text-muted-foreground">未注册 Runtime</p>
        ) : (
          <div className="divide-y divide-border">
            {runtimeInfos.map((info) => (
              <div key={info.type} className="flex items-center justify-between py-2.5">
                <div>
                  <p className="text-[15px] font-medium">{info.name}</p>
                  <p className="text-xs text-muted-foreground">{info.type}</p>
                </div>
                <span
                  className={
                    info.availability === 'available'
                      ? 'text-sm text-emerald-600'
                      : 'text-sm text-muted-foreground'
                  }
                >
                  {runtimeAvailabilityText(info)}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
