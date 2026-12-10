/**
 * 首跑引擎列表视图：标题、加载/失败/空态与引擎行。只渲染，不取数。
 */
import { ChevronRight, Loader2 } from 'lucide-react'
import { BrandMark } from '@/components/brand-mark'
import { RuntimeLogo } from '@/components/runtime-logo'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { type EngineRow, isLoggedIn, stateLabel, subtitle } from './engine-rows'

interface EnginePickerProps {
  pageReady: boolean
  computersFailed: boolean
  computersError: string | null
  noComputer: boolean
  offline: boolean
  readError: boolean
  host: boolean
  hostUnavailable: boolean
  hostRow: EngineRow | undefined
  noEngines: boolean
  visibleEngines: EngineRow[] | null | undefined
  onOpenRow: (row: EngineRow) => void
  onRetryComputers: () => void
  onRetryEngines: () => void
  onGoComputers: () => void
}

export function EnginePicker({
  pageReady,
  computersFailed,
  computersError,
  noComputer,
  offline,
  readError,
  host,
  hostUnavailable,
  hostRow,
  noEngines,
  visibleEngines,
  onOpenRow,
  onRetryComputers,
  onRetryEngines,
  onGoComputers,
}: EnginePickerProps) {
  return (
    <div className="mx-auto flex w-full max-w-[880px] flex-1 flex-col px-4 pb-16 pt-4 md:pt-10">
      <div className="text-center">
        <div className="flex items-center justify-center gap-2">
          <BrandMark className="size-8 text-brand" aria-hidden />
          <h1 className="text-lg font-semibold text-foreground">艺爪编程</h1>
        </div>
        {!host && <p className="mt-3 text-sm text-muted-foreground">选择一个编程引擎开始</p>}
      </div>

      {!pageReady ? (
        <div className="flex flex-1 items-center justify-center py-20">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      ) : computersFailed ? (
        <div className="flex flex-col items-center gap-2 py-20 text-center">
          <p className="text-sm text-foreground">读不到电脑列表</p>
          <p className="text-xs text-muted-foreground">{computersError}</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={onRetryComputers}>
            重新检测
          </Button>
        </div>
      ) : noComputer ? (
        <div className="flex flex-col items-center gap-2 py-20 text-center">
          <p className="text-sm text-foreground">还没有连接电脑</p>
          <p className="text-xs text-muted-foreground">去「我的 → 本机」添加这台电脑</p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onGoComputers}>
              去本机
            </Button>
            <Button variant="outline" size="sm" onClick={onRetryComputers}>
              重新检测
            </Button>
          </div>
        </div>
      ) : offline || readError ? (
        <div className="flex flex-col items-center gap-2 py-20 text-center">
          <p className="text-sm text-foreground">
            {host ? '读不到本机的编程引擎信息' : '读不到这台电脑上的引擎配置'}
          </p>
          <p className="text-xs text-muted-foreground">
            {host ? '确认本机服务在运行，然后重新检测' : '检查电脑是否开机、艺爪编程是否在运行'}
          </p>
          <Button variant="outline" size="sm" className="mt-2" onClick={onRetryEngines}>
            重新检测
          </Button>
        </div>
      ) : hostUnavailable ? (
        <div className="flex flex-col items-center gap-2 py-20 text-center">
          <p className="text-sm text-foreground">内置编程引擎不可用</p>
          <p className="text-xs text-muted-foreground">
            {hostRow ? (hostRow.reason ?? '状态不可用') : '没有读到这台设备的编程引擎'}
          </p>
          <p className="text-xs text-muted-foreground">请重新安装 App，或点下面重新检测。</p>
          <Button variant="outline" size="sm" className="mt-2" onClick={onRetryEngines}>
            重新检测
          </Button>
        </div>
      ) : noEngines ? (
        <div className="flex flex-col items-center gap-2 py-20 text-center">
          <p className="text-sm text-foreground">这台电脑上没有可用的编程引擎</p>
          <div className="mt-2 flex items-center gap-2">
            <Button variant="outline" size="sm" onClick={onGoComputers}>
              去本机查看
            </Button>
            <Button variant="outline" size="sm" onClick={onRetryEngines}>
              重新检测
            </Button>
          </div>
        </div>
      ) : (
        <div className="mt-5 grid grid-cols-1 gap-x-12 md:mt-10 md:grid-cols-2">
          {visibleEngines?.map((row) => (
            <button
              type="button"
              key={row.type}
              data-testid={'onboarding-row-' + row.type}
              onClick={() => onOpenRow(row)}
              className="flex w-full items-center gap-3 border-b border-border px-1 py-2.5 text-left transition-colors md:py-3.5 last:border-b-0 hover:bg-accent/60 md:[&:nth-last-child(-n+2)]:border-b-0"
            >
              <RuntimeLogo runtimeType={row.type} className="size-5" />
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium text-foreground">{row.label}</span>
                <span className="mt-0.5 block text-scroll whitespace-nowrap text-xs text-muted-foreground">
                  {subtitle(row)}
                </span>
              </span>
              <span
                className={cn(
                  'flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium',
                  row.credential?.state === 'configured' || isLoggedIn(row)
                    ? 'bg-primary/10 text-primary'
                    : 'bg-muted text-muted-foreground',
                )}
              >
                <span className="size-1.5 rounded-full bg-current opacity-70" />
                {stateLabel(row)}
              </span>
              <ChevronRight className="size-4 shrink-0 text-muted-foreground/40" />
            </button>
          ))}
        </div>
      )}

      {!host && pageReady && !noComputer && !offline && !readError && !noEngines && (
        <p className="mt-5 text-center text-xs text-muted-foreground md:mt-10">
          会读取这台电脑上已配置的引擎凭据，只用于创建模型配置。
        </p>
      )}
    </div>
  )
}
