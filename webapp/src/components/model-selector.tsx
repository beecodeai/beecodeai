import { ChevronRight, Loader2, Plus } from 'lucide-react'
import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { PickerModal } from '@/components/picker-modal'
import { Badge, Button } from '@/components/ui'
import type { BuiltinModels, BuiltinModelsStatus } from '@/lib/schemas/runtime-api'
import { cn } from '@/lib/utils'
import type { ProviderConfig } from '@/services/provider-store'

export type ModelSelectValue =
  | {
      type: 'provider'
      providerId: number | null
      modelId: string | null
      builtinModel: ''
    }
  | { type: 'builtin'; providerId: null; modelId: null; builtinModel: string }

interface ModelSelectFieldProps {
  value: ModelSelectValue
  onChange: (value: ModelSelectValue) => void
  providers: ProviderConfig[]
  builtinModels: BuiltinModels | null
  loading?: boolean
  /** 未登录空态里的登录入口；只在 status=logged-out 时渲染。 */
  builtinEmptyAction?: { label: string; onClick: () => void }
  /** 空态兜底文案里的引擎名；不传按 CodeBuddy 保持旧文案。 */
  runtimeLabel?: string
  /** 读取失败 / 列表为空空态里的重试；点它重新拉 agent/modelOptions。 */
  onRetry?: () => void
  /** 登录成功后自动打开选择器（递增触发：0 → 1）。 */
  openSignal?: number
}

function RadioIndicator({ checked }: { checked: boolean }) {
  return (
    <div
      className={cn(
        'flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2',
        checked ? 'border-primary' : 'border-muted-foreground',
      )}
    >
      {checked && <div className="h-2.5 w-2.5 rounded-full bg-primary" />}
    </div>
  )
}

function OptionRow({
  selected,
  title,
  subtitle,
  onClick,
  disabled = false,
}: {
  selected: boolean
  title: string
  subtitle?: string
  onClick: () => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className={cn(
        'w-full px-4 text-left transition-colors active:scale-[0.99]',
        selected ? 'bg-accent/50' : 'active:bg-muted',
        disabled && 'opacity-60',
      )}
    >
      <div className="flex min-h-[56px] items-center gap-3 border-b border-border py-3">
        <RadioIndicator checked={selected} />
        <div className="min-w-0 flex-1">
          <div className="text-scroll text-[17px] text-foreground">{title}</div>
          {subtitle && (
            <div className="mt-0.5 truncate text-[13px] text-muted-foreground">{subtitle}</div>
          )}
        </div>
        {selected && (
          <span className="ml-2 shrink-0 text-[13px] font-medium text-primary">已选</span>
        )}
      </div>
    </button>
  )
}

/**
 * 模型选择器：只负责「选模型」。
 *
 * CodeBuddy 未登录的入口在模型字段上（Agent 表单），登录流程是独立弹层；
 * 选择器里不再提供登录/切换，账号切换只在电脑详情页的 CodeBuddy 账号卡。
 */
export function ModelSelectField({
  value,
  onChange,
  providers,
  builtinModels,
  loading,
  builtinEmptyAction,
  runtimeLabel = 'CodeBuddy',
  onRetry,
  openSignal,
}: ModelSelectFieldProps) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [tab, setTab] = useState<'provider' | 'builtin'>(value.type)
  // 登录成功后由表单递增 openSignal，自动打开选择器；tab 跟随当前模型类型。
  useEffect(() => {
    if ((openSignal ?? 0) <= 0) return
    setOpen(true)
  }, [openSignal])
  const showBuiltin = builtinModels?.supported ?? false
  // 空态按 daemon 给的状态分三种动作：未登录→登录、读取失败/列表为空→重试、未安装→只给文案。
  // 老 daemon 没有 status 时按登录态兜底（未登录 → logged-out，否则 empty）。
  const builtinStatus: BuiltinModelsStatus =
    builtinModels?.status ?? (builtinModels?.loggedIn === false ? 'logged-out' : 'empty')
  const provider =
    value.type === 'provider' ? providers.find((item) => item.id === value.providerId) : undefined
  const builtin =
    value.type === 'builtin'
      ? builtinModels?.items.find((item) => item.value === value.builtinModel)
      : undefined
  function resolveDisplayText(): string {
    if (value.type === 'builtin') {
      if (builtin) {
        return builtin.value !== '' && builtin.displayName !== builtin.value
          ? `${builtin.displayName} · ${builtin.value}`
          : builtin.displayName
      }
      if (!value.builtinModel) return ''
      // 读取失败时无法判断候选清单，保留已保存值，不提示失效。
      if (builtinStatus === 'read-failed') return value.builtinModel
      // 清单非空但没有当前 ID：只说明它不在候选列表，不代表运行时不可用；提示改选即可。
      if (builtinModels && builtinModels.items.length > 0) {
        return `内置模型已不在可用列表（${value.builtinModel}）· 请重新选择`
      }
      return value.builtinModel
    }
    if (provider && value.modelId && provider.models.some((model) => model.id === value.modelId)) {
      return `${provider.name} · ${value.modelId}`
    }
    if (value.providerId) {
      return `自配模型配置不可用（请重新选择） · ${value.modelId ?? '未指定模型 ID'}`
    }
    return ''
  }
  const displayText = resolveDisplayText()

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen)
  }

  return (
    <>
      <button
        type="button"
        onClick={() => {
          setTab(showBuiltin ? value.type : 'provider')
          setOpen(true)
        }}
        disabled={loading}
        className={cn(
          'flex w-full items-center gap-2 py-1 text-sm',
          displayText ? 'text-foreground' : 'text-muted-foreground',
          loading && 'opacity-60',
        )}
      >
        {loading ? (
          <span className="flex items-center gap-2">
            <Loader2 size={14} className="animate-spin" />
            加载中...
          </span>
        ) : displayText ? (
          <>
            <Badge className="shrink-0 px-2 py-0.5 text-[11px] font-medium">
              {value.type === 'builtin' ? '内置' : '自配'}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-left">{displayText}</span>
          </>
        ) : (
          <span className="flex-1 text-left">选择模型</span>
        )}
        <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
      </button>
      <PickerModal
        desktopDialog
        visible={open}
        title="选择模型"
        onClose={() => handleOpenChange(false)}
        content={
          <div className="flex min-h-0 flex-1 flex-col pt-6">
            {showBuiltin && (
              <div className="mx-4 mb-2 flex shrink-0 rounded-lg bg-muted p-0.5">
                <button
                  type="button"
                  onClick={() => setTab('provider')}
                  className={cn(
                    'flex-1 rounded-md py-2 text-sm font-medium',
                    tab === 'provider'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground',
                  )}
                >
                  自配模型
                </button>
                <button
                  type="button"
                  onClick={() => setTab('builtin')}
                  className={cn(
                    'flex-1 rounded-md py-2 text-sm font-medium',
                    tab === 'builtin'
                      ? 'bg-background text-foreground shadow-sm'
                      : 'text-muted-foreground',
                  )}
                >
                  内置模型
                </button>
              </div>
            )}
            <div className="min-h-0 flex-1 overflow-auto">
              {tab === 'provider' || !showBuiltin ? (
                providers.length === 0 ? (
                  <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                    <Plus size={24} className="mb-3 text-muted-foreground" />
                    <p className="text-[15px] text-muted-foreground">暂无兼容的自配模型</p>
                    <Button
                      variant="outline"
                      size="sm"
                      className="mt-4"
                      onClick={() => {
                        setOpen(false)
                        navigate('/models/create')
                      }}
                    >
                      去创建
                    </Button>
                  </div>
                ) : (
                  providers.flatMap((provider) =>
                    provider.models.map((model) => (
                      <OptionRow
                        key={`${provider.id}:${model.id}`}
                        selected={
                          value.type === 'provider' &&
                          value.providerId === provider.id &&
                          value.modelId === model.id
                        }
                        title={`${provider.name} · ${model.id}`}
                        onClick={() => {
                          onChange({
                            type: 'provider',
                            providerId: provider.id,
                            modelId: model.id,
                            builtinModel: '',
                          })
                          setOpen(false)
                        }}
                      />
                    )),
                  )
                )
              ) : builtinModels && builtinModels.items.length > 0 ? (
                <div>
                  {builtinStatus === 'read-failed' && builtinModels.emptyMessage && (
                    <div className="flex items-center justify-between gap-3 px-4 py-3">
                      <p className="min-w-0 flex-1 text-[13px] leading-5 text-muted-foreground">
                        {builtinModels.emptyMessage}
                      </p>
                      {onRetry && (
                        <Button variant="outline" size="sm" className="shrink-0" onClick={onRetry}>
                          重试
                        </Button>
                      )}
                    </div>
                  )}
                  {builtinModels.items.map((item) => (
                    <OptionRow
                      key={item.value}
                      selected={value.type === 'builtin' && value.builtinModel === item.value}
                      title={item.displayName}
                      subtitle={
                        [item.displayName === item.value ? '' : item.value, item.description]
                          .filter(Boolean)
                          .join(' · ') || undefined
                      }
                      onClick={() => {
                        onChange({
                          type: 'builtin',
                          providerId: null,
                          modelId: null,
                          builtinModel: item.value,
                        })
                        setOpen(false)
                      }}
                    />
                  ))}
                </div>
              ) : (
                <div className="flex flex-1 flex-col items-center justify-center px-6 py-10 text-center">
                  <p className="text-[15px] leading-6 text-muted-foreground">
                    {loading
                      ? '正在加载…'
                      : builtinModels?.emptyMessage ||
                        (builtinStatus === 'logged-out'
                          ? `登录后可使用 ${runtimeLabel} 内置模型`
                          : '暂无可用的内置模型')}
                  </p>
                  {/* 登录入口只在「已安装 + 确认未登录」时出现；未安装 / 读取失败 / 列表为空都不放登录按钮。 */}
                  {!loading && builtinStatus === 'logged-out' && builtinEmptyAction && (
                    <Button
                      variant="primary"
                      size="lg"
                      className="mt-4"
                      onClick={() => {
                        setOpen(false)
                        builtinEmptyAction.onClick()
                      }}
                    >
                      {builtinEmptyAction.label}
                    </Button>
                  )}
                  {!loading &&
                    (builtinStatus === 'read-failed' || builtinStatus === 'empty') &&
                    onRetry && (
                      <Button variant="outline" size="sm" className="mt-4" onClick={onRetry}>
                        重试
                      </Button>
                    )}
                </div>
              )}
            </div>
          </div>
        }
      />
    </>
  )
}
