/**
 * daemon 升级 Drawer
 *
 * 默认升级到最新版本，可展开「选择版本」（新→旧，≤10）。
 * 过程文案简洁、可离开；完成后同一 Drawer 变「升级完成 / 升级失败」。
 * 状态由父级 detail-data 持有：关闭再打开仍能看到进行中的升级。
 */

import { AlertCircle, ChevronDown, Loader2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { cn } from '@/lib/utils'
import type { UpgradeState } from './detail-data'

function isDowngrade(target: string | null, installed: string | null): boolean {
  return target !== null && installed !== null && target < installed
}

export function UpgradeDrawer({
  open,
  onOpenChange,
  installedBuildId,
  latestBuildId,
  versions,
  online,
  upgrade,
  onStart,
  onReset,
}: {
  open: boolean
  onOpenChange(open: boolean): void
  installedBuildId: string | null
  latestBuildId: string | null
  versions: string[]
  online: boolean
  upgrade: UpgradeState
  onStart(buildId: string): void
  onReset(): void
}) {
  const [selected, setSelected] = useState<string | null>(latestBuildId)
  const [showVersions, setShowVersions] = useState(false)

  // 每次重新打开、且不在进行中时，回到「升级到最新版本」的默认选择
  useEffect(() => {
    if (!open) return
    if (upgrade.phase === 'idle') {
      setSelected(latestBuildId)
      setShowVersions(false)
    }
  }, [open, latestBuildId, upgrade.phase])

  const processing = upgrade.phase === 'pending'
  const finished = upgrade.phase === 'done'
  const failed = upgrade.phase === 'failed' || upgrade.phase === 'timeout'
  const target = processing || finished || failed ? upgrade.target : selected
  const downgrade = isDowngrade(target, installedBuildId)

  const title = processing
    ? '正在升级'
    : finished
      ? '升级完成'
      : upgrade.phase === 'timeout'
        ? '升级超时'
        : failed
          ? '升级失败'
          : selected
            ? `${downgrade ? '降级到' : '升级到'} ${selected}`
            : '升级 daemon'

  const description = processing
    ? '正在处理，可以离开此页面'
    : finished
      ? `已升级到 ${upgrade.target}`
      : upgrade.phase === 'timeout'
        ? '升级超时，请稍后刷新查看'
        : failed
          ? '升级失败，请重试'
          : '升级只替换这台电脑上的 daemon，正在运行的会话不受影响。'

  function close(): void {
    if (finished || failed) onReset()
    onOpenChange(false)
  }

  return (
    <Drawer open={open} onOpenChange={(value) => (value ? onOpenChange(true) : close())}>
      <DrawerContent>
        <DrawerHeader className="text-left">
          <DrawerTitle>{title}</DrawerTitle>
          <DrawerDescription className="mt-2 leading-6">{description}</DrawerDescription>
        </DrawerHeader>

        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3">
          {!online && upgrade.phase === 'idle' && (
            <p className="rounded-lg bg-yellow-500/10 px-3 py-2 text-sm text-yellow-700">
              电脑离线，指令会在它上线后自动执行
            </p>
          )}

          {processing && (
            <p className="flex items-center gap-2 py-4 text-sm text-muted-foreground">
              <Loader2 size={16} className="animate-spin" />
              正在等待电脑完成升级…
            </p>
          )}

          {upgrade.phase === 'failed' && upgrade.message && (
            <p className="flex items-start gap-2 py-2 text-sm text-destructive">
              <AlertCircle size={16} className="mt-0.5 shrink-0" />
              <span>{upgrade.message}</span>
            </p>
          )}

          {upgrade.phase === 'idle' && versions.length > 1 && (
            <div className="rounded-lg border border-border">
              <button
                type="button"
                aria-label="选择版本"
                aria-expanded={showVersions}
                className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm"
                onClick={() => setShowVersions((value) => !value)}
              >
                <span className="shrink-0 text-muted-foreground">版本</span>
                <span className="min-w-0 flex-1 truncate text-right font-mono text-xs">
                  {selected ?? '选择版本'}
                </span>
                {selected === latestBuildId && (
                  <span className="shrink-0 text-xs text-muted-foreground">最新</span>
                )}
                <ChevronDown
                  size={16}
                  className={cn(
                    'text-muted-foreground transition-transform',
                    showVersions && 'rotate-180',
                  )}
                />
              </button>
              {showVersions && (
                <ul className="border-t border-border">
                  {versions.map((version) => {
                    const current = version === installedBuildId
                    const latest = version === latestBuildId
                    return (
                      <li key={version}>
                        <button
                          type="button"
                          aria-pressed={selected === version}
                          className={cn(
                            'flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm',
                            selected === version && 'bg-muted',
                          )}
                          onClick={() => setSelected(version)}
                        >
                          <span className="min-w-0 flex-1 truncate font-mono">{version}</span>
                          {current && (
                            <span className="shrink-0 text-xs text-muted-foreground">当前</span>
                          )}
                          {latest && (
                            <span className="shrink-0 text-xs text-muted-foreground">最新</span>
                          )}
                        </button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>
          )}
        </div>

        <DrawerFooter>
          {processing ? (
            <Button variant="outline" size="lg" onClick={close}>
              知道了
            </Button>
          ) : finished ? (
            <Button variant="primary" size="lg" onClick={close}>
              完成
            </Button>
          ) : failed ? (
            <>
              {target && (
                <Button variant="primary" size="lg" onClick={() => onStart(target)}>
                  重试
                </Button>
              )}
              <Button variant="outline" size="lg" onClick={close}>
                关闭
              </Button>
            </>
          ) : (
            <Button
              variant="primary"
              size="lg"
              disabled={!selected}
              onClick={() => selected && onStart(selected)}
            >
              {downgrade ? '降级' : '升级'}
            </Button>
          )}
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}
