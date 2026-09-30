/**
 * PickerModal — Reusable bottom-sheet modal for selecting an item.
 * 支持单选和多选模式。
 */

import { Check, List, Upload } from 'lucide-react'
import { type ReactNode, useEffect, useMemo } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/index.js'
import { cn } from '@/lib/utils'

export type PickerId = string | number

export interface PickerItem {
  id: PickerId
  label: string
  /** 名称后的可选小标签（如「推荐」）；不影响选中逻辑。 */
  badge?: string
  subtitle?: string
  /** 置灰不可选（单选/多选均跳过） */
  disabled?: boolean
  /** 禁用时的原因；未提供时保持既有默认提示。 */
  disabledDescription?: string
}

interface PickerModalProps {
  visible: boolean
  title: string
  items: PickerItem[]
  selectedId?: PickerId | null // 单选模式
  onSelect?: (item: PickerItem) => void // 单选模式
  mode?: 'single' | 'multi' // 多选模式，默认 'single'
  selectedIds?: PickerId[] // 多选模式
  onToggle?: (item: PickerItem) => void // 多选模式
  /** 多选模式：底部按钮回调；提供后按钮不再自动关闭面板 */
  onConfirm?: () => void
  /** 多选确认按钮文案；默认「完成 (N 个已选)」 */
  confirmLabel?: string
  /** 多选确认按钮禁用 */
  confirmDisabled?: boolean
  /** 单选模式选中项右侧文案；默认「已选」 */
  selectedLabel?: string
  /** 单选项选中后是否自动关闭；默认 true */
  closeOnSelect?: boolean
  /** 标题下方的说明文字 */
  description?: string
  onClose: () => void
  emptyText?: string
  emptyAction?: {
    label: string
    onClick: () => void
  }
  topAction?: {
    label: string
    description?: string
    onClick: () => void
  }
  /** 标题下方的自定义内容（如「当前选中项 + 操作」） */
  header?: ReactNode
}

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

export function PickerModal({
  visible,
  title,
  items,
  selectedId,
  onSelect,
  mode = 'single',
  selectedIds = [],
  onToggle,
  onConfirm,
  confirmLabel,
  confirmDisabled,
  selectedLabel = '已选',
  closeOnSelect = true,
  description,
  onClose,
  emptyText = '没有可选项',
  emptyAction,
  topAction,
  header,
}: PickerModalProps) {
  useEffect(() => {
    if (visible) {
      document.body.style.overflow = 'hidden'
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible])

  const sortedItems = useMemo(() => {
    if (mode !== 'single' || !selectedId) return items
    const selected = items.find((item) => item.id === selectedId)
    const others = items.filter((item) => item.id !== selectedId)
    return selected ? [selected, ...others] : items
  }, [items, selectedId, mode])

  const handleItemClick = (item: PickerItem) => {
    if (item.disabled) return
    if (mode === 'multi') {
      onToggle?.(item)
    } else {
      onSelect?.(item)
      if (closeOnSelect) onClose()
    }
  }

  const isSingleEmpty = mode === 'single' && items.length === 0
  const isMultiEmpty = mode === 'multi' && items.length === 0

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className={cn(
        // 必须高于同页其它 bottom sheet（任务详情 Drawer/Dialog 都是 z-50），
        // 且显式 pointer-events-auto：vaul 打开时给 body 设了 pointer-events:none，
        // portal 出来的选择器会继承而点不到。
        'pointer-events-auto fixed inset-0 z-[60] transition-colors duration-200',
        visible ? 'visible bg-black/40' : 'invisible bg-black/0',
      )}
      onClick={onClose}
    >
      <div
        className={cn(
          'absolute bottom-0 left-0 right-0 bg-background rounded-t-2xl transition-transform duration-200 min-h-[50vh] max-h-[60vh] flex flex-col',
          visible ? 'translate-y-0' : 'translate-y-full',
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部拖动指示条 */}
        <div className="flex justify-center pt-2 pb-1 shrink-0">
          <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
        </div>

        {/* 标题 */}
        <div className="px-4 py-3 shrink-0">
          <h3 className="text-[17px] font-semibold text-foreground text-center">{title}</h3>
          {description && (
            <p className="mt-1.5 text-center text-[13px] leading-[18px] text-muted-foreground">
              {description}
            </p>
          )}
        </div>

        {/* 列表 */}
        <div className="overflow-auto flex-1">
          {header && <div className="px-4 pt-1">{header}</div>}
          {topAction && (
            <div className="px-4 pt-2 pb-1">
              <button
                type="button"
                className="flex w-full items-center gap-3 rounded-xl border border-primary/30 bg-primary/5 px-4 py-3 text-left active:scale-[0.99]"
                onClick={topAction.onClick}
              >
                <Upload size={20} className="shrink-0" />
                <span className="min-w-0 flex-1">
                  <span className="block text-[16px] font-medium text-foreground">
                    {topAction.label}
                  </span>
                  {topAction.description && (
                    <span className="mt-0.5 block text-[13px] leading-[18px] text-muted-foreground">
                      {topAction.description}
                    </span>
                  )}
                </span>
              </button>
            </div>
          )}
          {isSingleEmpty || isMultiEmpty ? (
            <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
              <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-3">
                <List size={24} className="text-muted-foreground" />
              </div>
              <p className="text-[15px] text-muted-foreground">{emptyText}</p>
              {emptyAction && (
                <Button variant="outline" size="sm" className="mt-4" onClick={emptyAction.onClick}>
                  {emptyAction.label}
                </Button>
              )}
            </div>
          ) : (
            sortedItems.map((item) => {
              const isSelected =
                mode === 'single' ? item.id === selectedId : selectedIds.includes(item.id)
              const isDisabled = item.disabled ?? false
              return (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => handleItemClick(item)}
                  disabled={isDisabled}
                  className={cn(
                    'w-full text-left px-4 transition-colors',
                    isDisabled
                      ? 'opacity-40 cursor-not-allowed'
                      : cn(
                          'active:scale-[0.99]',
                          mode === 'single' && item.id === selectedId
                            ? 'bg-accent/50'
                            : 'active:bg-muted',
                        ),
                  )}
                >
                  <div className="flex items-center gap-3 min-h-[56px] py-3 border-b border-border">
                    {mode === 'single' && <RadioIndicator checked={isSelected} />}
                    {mode === 'multi' && isSelected && (
                      <div className="w-5 h-5 rounded-md bg-primary flex items-center justify-center shrink-0">
                        <Check size={14} className="text-primary-foreground" />
                      </div>
                    )}
                    {mode === 'multi' && !isSelected && (
                      <div className="w-5 h-5 rounded-md border-2 border-muted-foreground shrink-0" />
                    )}
                    <div className="flex-1 min-w-0">
                      <div className="flex items-center text-[17px] text-foreground">
                        <span className="min-w-0 truncate">{item.label}</span>
                        {item.badge && (
                          <span className="ml-2 shrink-0 align-[2px] rounded-md bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                            {item.badge}
                          </span>
                        )}
                      </div>
                      {item.subtitle && (
                        <div className="mt-0.5 truncate text-[13px] leading-[18px] text-muted-foreground">
                          {item.subtitle}
                        </div>
                      )}
                    </div>
                    {isDisabled && (
                      <span className="text-[12px] text-muted-foreground shrink-0 ml-2">
                        {item.disabledDescription ?? '当前代码库'}
                      </span>
                    )}
                    {mode === 'single' && isSelected && !isDisabled && (
                      <span className="text-[13px] text-primary font-medium shrink-0 ml-2">
                        {selectedLabel}
                      </span>
                    )}
                  </div>
                </button>
              )
            })
          )}
        </div>

        {/* 多选模式：底部确认按钮 */}
        {mode === 'multi' && (
          <div className="px-4 py-3 border-t border-border shrink-0">
            <Button
              type="button"
              variant="primary"
              size="lg"
              className="w-full"
              disabled={confirmDisabled}
              onClick={onConfirm ?? onClose}
            >
              {confirmLabel ?? `完成 (${selectedIds.length} 个已选)`}
            </Button>
          </div>
        )}

        {/* 安全区 */}
        <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }} />
      </div>
    </div>,
    document.body,
  )
}
