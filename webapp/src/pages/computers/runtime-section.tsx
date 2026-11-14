/**
 * 电脑详情 — 编程软件区块
 *
 * Git for Windows 是 Windows 上真实存在的系统依赖，和编程引擎放在同一张卡：
 * 先依赖、后引擎，同一条 divide-y、同一种按钮、同一个错误详情抽屉。
 *
 * 展示各 Runtime 的可用状态；daemon 下发的 unavailableReason
 * 必须先经 runtimeAvailabilityText 人话化，不得原样透出。
 *
 * 安装阶段：同一时刻只有一行真正执行（转圈 + 已用时长），其余为「排队中」（静态图标）。
 * 失败行：行内只给一句人话原因，可打开详情抽屉查看并复制原始失败信息。
 */

import { Clock, Loader2, RefreshCw } from 'lucide-react'
import { useState } from 'react'
import {
  Button,
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerFooter,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui'
import { useClipboard } from '@/hooks/use-clipboard'
import { DEPENDENCY_LABELS } from '@/lib/dependency-labels'
import {
  dependencyAvailabilityText,
  dependencyInstallButtonText,
  runtimeAvailabilityText,
} from '@/lib/runtime-availability'
import { getRuntimeLabel } from '@/lib/runtime-labels'
import type { RuntimeInfo, SystemDependencyInfo } from '@/lib/schemas/computer-capabilities'

/** 详情抽屉默认只渲染的预览行数；超出部分点「展开全部」查看。 */
const DETAIL_PREVIEW_LINES = 20

/** 只有会轮询的详情页拼接「已 N 秒」；智能体运行时候选只显示阶段文案。 */
function installElapsedText(installElapsedMs: number | undefined): string {
  if (installElapsedMs === undefined) return ''
  const totalSeconds = Math.max(0, Math.floor(installElapsedMs / 1000))
  const text =
    totalSeconds < 60
      ? `${totalSeconds} 秒`
      : `${Math.floor(totalSeconds / 60)} 分 ${totalSeconds % 60} 秒`
  return `（已 ${text}）`
}

/** 已装版本高于云端适配上限：只说事实，给可装回的目标版本在按钮上。 */
function compatOutOfRangeText(info: RuntimeInfo): string {
  const current = info.version ? `当前 v${info.version}` : '当前版本未知'
  return `${current} · 超出适配范围`
}

function installButtonText(info: RuntimeInfo): string {
  return info.installPhase === 'queued' ? '排队中' : '安装中'
}

function installStatusText(info: RuntimeInfo): string {
  return `${runtimeAvailabilityText(info)}${installElapsedText(info.installElapsedMs)}`
}

function dependencyStatusText(info: SystemDependencyInfo): string {
  return `${dependencyAvailabilityText(info)}${installElapsedText(info.installElapsedMs)}`
}

interface InstallErrorDetail {
  label: string
  identifier: string
  error?: string
  errorDetail?: string
  version?: string
  latestVersion?: string
}

/** 复制内容自包含：即使只收到一段粘贴文本，也能知道是哪个软件、哪个版本、哪一步。 */
function buildCopyText(detail: InstallErrorDetail): string {
  const currentVersion = detail.version ? `v${detail.version}` : '未安装'
  const targetVersion = detail.latestVersion ? `v${detail.latestVersion}` : '最新版本'
  return [
    '【艺爪编程 安装失败】',
    `软件: ${detail.label} (${detail.identifier})`,
    `当前版本: ${currentVersion}`,
    `目标版本: ${targetVersion}`,
    `原因: ${detail.error ?? '安装失败'}`,
    '— 详情 —',
    detail.errorDetail ?? '没有捕获到输出',
  ].join('\n')
}

function InstallErrorDetailDrawer({
  detail,
  onClose,
}: {
  detail: InstallErrorDetail | null
  onClose(): void
}) {
  const { copy, copied } = useClipboard()
  const [expanded, setExpanded] = useState(false)
  const text = detail?.errorDetail ?? ''
  const lines = text.split('\n')
  const preview = expanded ? lines : lines.slice(0, DETAIL_PREVIEW_LINES)
  const hiddenCount = Math.max(lines.length - DETAIL_PREVIEW_LINES, 0)

  return (
    <Drawer open={detail !== null} onOpenChange={(value) => (!value ? onClose() : undefined)}>
      <DrawerContent>
        <DrawerHeader className="text-left">
          <DrawerTitle>安装失败详情</DrawerTitle>
          <DrawerDescription className="mt-2 leading-6">
            {detail ? `${detail.label} · ${detail.error ?? '安装失败'}` : ''}
          </DrawerDescription>
        </DrawerHeader>
        <div className="min-h-0 flex-1 space-y-3 overflow-auto px-4 pt-3">
          <pre className="select-text whitespace-pre-wrap break-all rounded-lg bg-muted p-3 font-mono text-xs leading-5">
            {preview.join('\n')}
          </pre>
          {!expanded && hiddenCount > 0 && (
            <button
              type="button"
              className="w-full text-center text-xs text-muted-foreground underline"
              onClick={() => setExpanded(true)}
            >
              展开全部（共 {lines.length} 行）
            </button>
          )}
        </div>
        <DrawerFooter>
          <Button
            variant="primary"
            size="lg"
            onClick={() => detail && void copy(buildCopyText(detail))}
          >
            {copied ? '已复制' : '复制详情'}
          </Button>
          <Button variant="outline" size="lg" onClick={onClose}>
            关闭
          </Button>
        </DrawerFooter>
      </DrawerContent>
    </Drawer>
  )
}

export function RuntimeSection({
  runtimeInfos,
  dependencies = [],
  loading,
  error,
  onRetry,
  onInstall,
  onInstallDependency,
}: {
  runtimeInfos: RuntimeInfo[]
  dependencies?: SystemDependencyInfo[]
  loading: boolean
  error: string | null
  onRetry(): void
  onInstall(runtimeType: string): void
  onInstallDependency(dependencyId: SystemDependencyInfo['id']): void
}) {
  const [detail, setDetail] = useState<InstallErrorDetail | null>(null)
  const hasInstalling =
    runtimeInfos.some((info) => info.installing) ||
    dependencies.some((info) => info.status === 'installing')
  const isEmpty = runtimeInfos.length === 0 && dependencies.length === 0
  return (
    <section>
      <div className="flex items-center justify-between px-4 py-3">
        <h2 className="text-sm font-medium text-muted-foreground">编程软件</h2>
        <Button
          variant="ghost"
          size="sm"
          aria-label="重试编程软件信息"
          disabled={loading}
          onClick={onRetry}
        >
          {loading ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
        </Button>
      </div>
      <div className="px-4 pb-3">
        {hasInstalling && (
          <p className="mb-2 text-xs text-muted-foreground">首次安装或升级需 2~5 分钟</p>
        )}
        {loading && runtimeInfos.length === 0 && dependencies.length === 0 ? (
          <p className="text-sm text-muted-foreground">正在读取…</p>
        ) : error ? (
          // 失败只表达一次事实：离线/出错时不能断言"没有可用工具"，故不叠加空态文案
          <p className="text-sm text-muted-foreground">{error}</p>
        ) : isEmpty ? (
          <p className="text-sm text-muted-foreground">暂无可用的编程软件</p>
        ) : (
          <div className="divide-y divide-border">
            {dependencies.map((info) => (
              <div key={info.id} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium">{DEPENDENCY_LABELS[info.id].name}</p>
                  <p
                    className={
                      info.status === 'error'
                        ? 'mt-0.5 whitespace-pre-line text-xs text-destructive'
                        : info.status === 'ready'
                          ? 'mt-0.5 whitespace-pre-line text-xs text-emerald-600'
                          : 'mt-0.5 whitespace-pre-line text-xs text-muted-foreground'
                    }
                  >
                    {info.status === 'installing' &&
                      (info.installPhase === 'queued' ? (
                        <Clock size={12} className="mr-1 inline" />
                      ) : (
                        <Loader2 size={12} className="mr-1 inline animate-spin" />
                      ))}
                    {dependencyStatusText(info)}
                    {info.status === 'error' && info.errorDetail && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="underline"
                          onClick={() =>
                            setDetail({
                              label: DEPENDENCY_LABELS[info.id].name,
                              identifier: info.id,
                              error: info.error,
                              errorDetail: info.errorDetail,
                              version: info.version,
                              latestVersion: info.latestVersion,
                            })
                          }
                        >
                          查看详情
                        </button>
                      </>
                    )}
                  </p>
                </div>
                {info.installable && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={info.status === 'installing'}
                    onClick={() => onInstallDependency(info.id)}
                  >
                    {dependencyInstallButtonText(info)}
                  </Button>
                )}
              </div>
            ))}
            {runtimeInfos.map((info) => (
              <div key={info.type} className="flex items-center justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <p className="text-[15px] font-medium">{getRuntimeLabel(info.type)}</p>
                  <p
                    className={
                      info.error
                        ? 'mt-0.5 text-xs text-destructive'
                        : info.compatOutOfRange
                          ? 'mt-0.5 text-xs text-amber-600'
                          : info.availability === 'available' &&
                              !info.installing &&
                              !info.blockedByDependency
                            ? 'mt-0.5 text-xs text-emerald-600'
                            : 'mt-0.5 text-xs text-muted-foreground'
                    }
                  >
                    {info.installing &&
                      (info.installPhase === 'queued' ? (
                        <Clock size={12} className="mr-1 inline" />
                      ) : (
                        <Loader2 size={12} className="mr-1 inline animate-spin" />
                      ))}
                    {info.installing
                      ? installStatusText(info)
                      : info.error
                        ? runtimeAvailabilityText(info)
                        : info.compatOutOfRange
                          ? compatOutOfRangeText(info)
                          : runtimeAvailabilityText(info)}
                    {!info.installing && info.error && info.errorDetail && (
                      <>
                        {' · '}
                        <button
                          type="button"
                          className="underline"
                          onClick={() =>
                            setDetail({
                              label: getRuntimeLabel(info.type),
                              identifier: info.type,
                              error: info.error,
                              errorDetail: info.errorDetail,
                              version: info.version,
                              latestVersion: info.latestVersion,
                            })
                          }
                        >
                          查看详情
                        </button>
                      </>
                    )}
                  </p>
                </div>
                {info.execution === 'externalProduct' &&
                  info.installable &&
                  !info.blockedByDependency && (
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={info.installing}
                      onClick={() => onInstall(info.type)}
                    >
                      {info.installing
                        ? installButtonText(info)
                        : info.error
                          ? '重试'
                          : info.availability === 'available'
                            ? info.compatOutOfRange && info.latestVersion
                              ? `安装 v${info.latestVersion}`
                              : info.updateAvailable
                                ? '升级'
                                : '重装'
                            : '安装'}
                    </Button>
                  )}
              </div>
            ))}
          </div>
        )}
      </div>
      <InstallErrorDetailDrawer
        key={detail?.identifier ?? 'none'}
        detail={detail}
        onClose={() => setDetail(null)}
      />
    </section>
  )
}
