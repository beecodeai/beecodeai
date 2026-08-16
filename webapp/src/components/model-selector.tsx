/**
 * ModelSelectField — Agent 模型选择字段
 *
 * 表单一行展示：类型 badge（内置/自配）+ 模型名 + 箭头。
 * 点击弹出底部抽屉选择器，支持内置模型的 Runtime 在抽屉内以 Tab 切换。
 * 抽屉开关状态封装在组件内部，父组件只关心 value / onChange。
 */
import { ChevronRight, Loader2, Plus } from 'lucide-react'
import { useState } from 'react'
import { useNavigate } from 'react-router'
import { Badge, Button } from '@/components/ui'
import {
  Drawer,
  DrawerContent,
  DrawerDescription,
  DrawerHeader,
  DrawerTitle,
} from '@/components/ui/drawer'
import type { RuntimeListModelsResponse } from '@/lib/schemas/runtime-api'
import { cn } from '@/lib/utils'
import { getProviderModel } from '@/services/provider-manager'
import type { ProviderConfig } from '@/services/provider-store'

export type ModelType = 'provider' | 'builtin'

export interface ModelSelectValue {
  /** 当前选择类型 */
  type: ModelType
  /** 自配模型 provider id（type=provider 时有效） */
  providerId: number | null
  /** 内置模型 value，空字符串表示默认模型（type=builtin 时有效） */
  builtinModel: string
}

interface ModelSelectFieldProps {
  value: ModelSelectValue
  onChange: (value: ModelSelectValue) => void
  providers: ProviderConfig[]
  builtinModels: RuntimeListModelsResponse | null
  loading?: boolean
}

/** 单选指示器，复用 PickerModal 的圆形 radio 样式 */
function RadioIndicator({ checked }: { checked: boolean }) {
  if (checked) {
    return (
      <div className="w-5 h-5 rounded-full border-2 border-primary flex items-center justify-center shrink-0">
        <div className="w-2.5 h-2.5 rounded-full bg-primary" />
      </div>
    )
  }
  return <div className="w-5 h-5 rounded-full border-2 border-muted-foreground shrink-0" />
}

/** 抽屉内的一行可选项 */
function OptionRow({
  selected,
  title,
  subtitle,
  onClick,
}: {
  selected: boolean
  title: string
  subtitle?: string
  onClick: () => void
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'w-full text-left px-4 transition-colors active:scale-[0.99]',
        selected ? 'bg-accent/50' : 'active:bg-muted',
      )}
    >
      <div className="flex items-center gap-3 min-h-[56px] py-3 border-b border-border">
        <RadioIndicator checked={selected} />
        <div className="flex-1 min-w-0">
          <div className="text-[17px] text-foreground truncate">{title}</div>
          {subtitle && (
            <div className="text-[13px] text-muted-foreground mt-0.5 leading-[18px] truncate">
              {subtitle}
            </div>
          )}
        </div>
        {selected && (
          <span className="text-[13px] text-primary font-medium shrink-0 ml-2">已选</span>
        )}
      </div>
    </button>
  )
}

export function ModelSelectField({
  value,
  onChange,
  providers,
  builtinModels,
  loading,
}: ModelSelectFieldProps) {
  const navigate = useNavigate()
  const [open, setOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<ModelType>(value.type)

  const showTabs = builtinModels?.supported ?? false
  const isBuiltinLoggedIn = builtinModels?.loggedIn ?? false

  // 根据当前值推导表单行展示文本
  const builtinDisplayName =
    value.type === 'builtin' && builtinModels
      ? (builtinModels.items.find((m) => m.value === value.builtinModel)?.displayName ??
        value.builtinModel)
      : ''
  const providerModelName =
    value.type === 'provider' && value.providerId
      ? getProviderModel(value.providerId, providers)
      : undefined
  const displayText =
    value.type === 'provider' && value.providerId
      ? `${providers.find((provider) => provider.id === value.providerId)?.name ?? `#${value.providerId}`}${providerModelName ? ` · ${providerModelName}` : ''}`
      : value.type === 'builtin'
        ? builtinDisplayName
        : ''

  function openPicker() {
    // 不支持内置时强制定位到自配 Tab
    setDrawerTab(showTabs ? value.type : 'provider')
    setOpen(true)
  }

  function selectProvider(id: number) {
    onChange({ type: 'provider', providerId: id, builtinModel: '' })
    setOpen(false)
  }

  function selectBuiltin(modelValue: string) {
    onChange({ type: 'builtin', providerId: null, builtinModel: modelValue })
    setOpen(false)
  }

  function goCreateProvider() {
    setOpen(false)
    navigate('/models/create')
  }

  return (
    <>
      {/* 表单行 */}
      <button
        type="button"
        onClick={openPicker}
        disabled={loading}
        className={cn(
          'w-full flex items-center gap-2 py-1 text-sm',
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
            <Badge
              className={cn(
                'shrink-0 px-2 py-0.5 text-[11px] font-medium',
                value.type === 'builtin'
                  ? 'border-primary/40 bg-primary/10 text-primary'
                  : 'border-border bg-muted/60 text-muted-foreground',
              )}
            >
              {value.type === 'builtin' ? '内置' : '自配'}
            </Badge>
            <span className="flex-1 min-w-0 text-left truncate">{displayText}</span>
          </>
        ) : (
          <span className="flex-1 text-left">选择模型</span>
        )}
        <ChevronRight size={16} className="text-muted-foreground shrink-0" />
      </button>

      {/* 底部抽屉选择器 */}
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>选择模型</DrawerTitle>
            <DrawerDescription className="sr-only">
              选择自配模型或当前 Runtime 的内置模型
            </DrawerDescription>
          </DrawerHeader>

          {/* Tab 栏（仅支持内置模型时显示） */}
          {showTabs && (
            <div className="flex bg-muted rounded-lg p-0.5 mx-4 mb-1">
              <button
                type="button"
                onClick={() => setDrawerTab('provider')}
                className={cn(
                  'flex-1 py-2 text-sm font-medium rounded-md transition-colors',
                  drawerTab === 'provider'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground',
                )}
              >
                自配模型
              </button>
              <button
                type="button"
                onClick={() => setDrawerTab('builtin')}
                className={cn(
                  'flex-1 py-2 text-sm font-medium rounded-md transition-colors',
                  drawerTab === 'builtin'
                    ? 'bg-background text-foreground shadow-sm'
                    : 'text-muted-foreground',
                )}
              >
                内置模型
              </button>
            </div>
          )}

          {/* 列表区域 */}
          <div className="min-h-0 flex-1 overflow-auto">
            {drawerTab === 'provider' || !showTabs ? (
              providers.length === 0 ? (
                <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                  <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-3">
                    <Plus size={24} className="text-muted-foreground" />
                  </div>
                  <p className="text-[15px] text-muted-foreground">暂无模型配置</p>
                  <Button variant="outline" size="sm" className="mt-4" onClick={goCreateProvider}>
                    去创建
                  </Button>
                </div>
              ) : (
                providers.map((p) => {
                  const modelName = getProviderModel(p.id, providers)
                  return (
                    <OptionRow
                      key={p.id}
                      selected={value.type === 'provider' && value.providerId === p.id}
                      title={`${p.name} · #${p.id}`}
                      subtitle={modelName}
                      onClick={() => selectProvider(p.id)}
                    />
                  )
                })
              )
            ) : isBuiltinLoggedIn ? (
              builtinModels!.items.map((m) => (
                <OptionRow
                  key={m.value}
                  selected={value.type === 'builtin' && value.builtinModel === m.value}
                  title={m.displayName}
                  subtitle={m.description || undefined}
                  onClick={() => selectBuiltin(m.value)}
                />
              ))
            ) : (
              <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
                <p className="text-[15px] text-muted-foreground">
                  {builtinModels?.emptyMessage || '暂无可用的内置模型'}
                </p>
              </div>
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}
