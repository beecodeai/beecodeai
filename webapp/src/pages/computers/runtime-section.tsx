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
  if (info.execution === 'embedded') return '随 Daemon 提供'
  if (!info.installable) return '此平台暂不支持'
  if (info.installing) return '正在安装…'
  if (info.error) return info.error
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
  onInstall,
}: {
  runtimeInfos: RuntimeInfo[]
  loading: boolean
  error: string | null
  onRetry(): void
  onInstall(runtimeType: string): void
}) {
  const anyInstalling = runtimeInfos.some((info) => info.installing)
  return (
    <section>
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-sm font-medium text-muted-foreground">运行环境</h2>
        <Button
          variant="ghost"
          size="sm"
          aria-label="重试编程工具信息"
          disabled={loading}
          onClick={onRetry}
        >
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </Button>
      </div>
      <div className="px-4 pb-3">
        {loading && runtimeInfos.length === 0 ? (
          <p className="text-sm text-muted-foreground">正在读取…</p>
        ) : error ? (
          // 失败只表达一次事实：离线/出错时不能断言"没有可用工具"，故不叠加空态文案
          <p className="text-sm text-muted-foreground">{error}</p>
        ) : runtimeInfos.length === 0 ? (
          <p className="text-sm text-muted-foreground">暂无可用的编程工具</p>
        ) : (
          <div className="divide-y divide-border">
            {runtimeInfos.map((info) => (
              <div key={info.type} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium">{info.name}</p>
                  <p
                    className={
                      info.error
                        ? 'mt-0.5 text-xs text-destructive'
                        : info.availability === 'available' && !info.installing
                          ? 'mt-0.5 text-xs text-emerald-600'
                          : 'mt-0.5 text-xs text-muted-foreground'
                    }
                  >
                    {info.installing && <Loader2 size={12} className="mr-1 inline animate-spin" />}
                    {runtimeAvailabilityText(info)}
                  </p>
                </div>
                {info.execution === 'externalProduct' && info.installable && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={anyInstalling}
                    onClick={() => onInstall(info.type)}
                  >
                    {info.installing
                      ? '安装中'
                      : info.error
                        ? '重试'
                        : info.availability === 'available'
                          ? '升级'
                          : '安装'}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  )
}
