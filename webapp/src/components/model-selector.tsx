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
import type { BuiltinModels } from '@/lib/schemas/runtime-api'
import { cn } from '@/lib/utils'
import type { ProviderConfig } from '@/services/provider-store'

export type ModelSelectValue =
  | { type: 'provider'; providerId: number | null; modelId: string | null; builtinModel: '' }
  | { type: 'builtin'; providerId: null; modelId: null; builtinModel: string }

interface ModelSelectFieldProps {
  value: ModelSelectValue
  onChange: (value: ModelSelectValue) => void
  providers: ProviderConfig[]
  builtinModels: BuiltinModels | null
  loading?: boolean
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
        'w-full px-4 text-left transition-colors active:scale-[0.99]',
        selected ? 'bg-accent/50' : 'active:bg-muted',
      )}
    >
      <div className="flex min-h-[56px] items-center gap-3 border-b border-border py-3">
        <RadioIndicator checked={selected} />
        <div className="min-w-0 flex-1">
          <div className="truncate text-[17px] text-foreground">{title}</div>
          {subtitle && (
            <div className="mt-0.5 truncate text-[13px] leading-[18px] text-muted-foreground">
              {subtitle}
            </div>
          )}
        </div>
        {selected && (
          <span className="ml-2 shrink-0 text-[13px] font-medium text-primary">已选</span>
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
  const [tab, setTab] = useState<'provider' | 'builtin'>(value.type)
  const showBuiltin = builtinModels?.supported ?? false
  const provider =
    value.type === 'provider' ? providers.find((item) => item.id === value.providerId) : undefined
  const builtin =
    value.type === 'builtin'
      ? builtinModels?.items.find((item) => item.value === value.builtinModel)
      : undefined
  const displayText =
    value.type === 'builtin'
      ? (builtin?.displayName ?? (value.builtinModel || '默认'))
      : provider
        ? `${provider.name} · ${value.modelId ?? '默认'}`
        : ''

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
              {value.type === 'builtin' ? '内置' : '供应商'}
            </Badge>
            <span className="min-w-0 flex-1 truncate text-left">{displayText}</span>
          </>
        ) : (
          <span className="flex-1 text-left">选择模型</span>
        )}
        <ChevronRight size={16} className="shrink-0 text-muted-foreground" />
      </button>
      <Drawer open={open} onOpenChange={setOpen}>
        <DrawerContent>
          <DrawerHeader>
            <DrawerTitle>选择模型</DrawerTitle>
            <DrawerDescription className="sr-only">
              选择自配模型或当前 Runtime 的内置模型
            </DrawerDescription>
          </DrawerHeader>
          {showBuiltin && (
            <div className="mx-4 mb-1 flex rounded-lg bg-muted p-0.5">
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
                供应商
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
                  <p className="text-[15px] text-muted-foreground">暂无兼容的模型供应商</p>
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
                  [null, ...provider.models.map((model) => model.id)].map((modelId) => (
                    <OptionRow
                      key={`${provider.id}:${modelId ?? ''}`}
                      selected={
                        value.type === 'provider' &&
                        value.providerId === provider.id &&
                        value.modelId === modelId
                      }
                      title={modelId ?? '默认'}
                      subtitle={provider.name}
                      onClick={() => {
                        onChange({
                          type: 'provider',
                          providerId: provider.id,
                          modelId,
                          builtinModel: '',
                        })
                        setOpen(false)
                      }}
                    />
                  )),
                )
              )
            ) : builtinModels?.loggedIn ? (
              builtinModels.items.map((item) => (
                <OptionRow
                  key={item.value}
                  selected={value.type === 'builtin' && value.builtinModel === item.value}
                  title={item.displayName}
                  subtitle={item.description || undefined}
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
              ))
            ) : (
              <div className="px-6 py-12 text-center text-[15px] text-muted-foreground">
                {builtinModels?.emptyMessage || '暂无可用的内置模型'}
              </div>
            )}
          </div>
        </DrawerContent>
      </Drawer>
    </>
  )
}
