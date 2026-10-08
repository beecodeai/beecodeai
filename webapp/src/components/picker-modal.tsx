/**
 * PickerModal — 可复用底部选择弹层：单选/多选，可选搜索、双 tab（第二个 tab 渲染自定义内容）。
 *
 * 高度与通用 DrawerContent 同一规则：min-h-[30vh] max-h-[70vh]，内容超出时内部滚动；
 * 不要在此写死高度，调用方也不要按场景改高度。
 *
 * 为什么手写 portal 而不用 vaul Drawer：选择器要在其它 bottom sheet 之上打开（z-[60]），
 * 且 vaul 打开时给 body 设了 pointer-events:none，portal 必须显式 pointer-events-auto。
 *
 * 双 tab：两个 panel 占同一个 grid 内容格（col-start-1 row-start-1），内容区高度取较高者，
 * 切 tab 只切 visibility；非激活用 invisible——保留布局高度，且 visibility:hidden 已移出
 * 可访问性树；不能用 hidden（display:none 不贡献高度，内容区会缩回）。
 *
 * 默认行为是共享契约：默认高度、多选默认确认文案、header 位置等不要顺手改；新行为用新 prop
 * 门控，改默认值前先 grep 全部调用方（见 docs/development.md 送审门禁）。
 */

import { Check, List, Loader2, Search, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/index.js'
import { cn } from '@/lib/utils'

export type PickerId = string | number

export interface PickerItem {
  id: PickerId
  label: string
  badge?: string
  /** 名称后的归属标签（个人 / 库名）。 */
  tag?: string
  subtitle?: string
  /** 搜索附加匹配词（如 Git 地址、本地路径）；只影响搜索，不影响展示。 */
  keywords?: string[]
  disabled?: boolean
  disabledDescription?: string
}

interface PickerModalProps {
  visible: boolean
  title: string
  items: PickerItem[]
  selectedId?: PickerId | null
  onSelect?: (item: PickerItem) => void
  mode?: 'single' | 'multi'
  selectedIds?: PickerId[]
  onToggle?: (item: PickerItem) => void
  onConfirm?: () => void
  confirmLabel?: string
  confirmDisabled?: boolean
  selectedLabel?: string
  closeOnSelect?: boolean
  description?: string
  onClose: () => void
  emptyText?: string
  emptyAction?: {
    label: string
    onClick: () => void
  }
  header?: ReactNode
  /** 选项异步加载中；默认 false（不改变既有选择器行为）。 */
  loading?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  searchEmptyText?: string
  /** 双 tab：第一个 tab 是列表，第二个渲染 secondaryTab.content；提供后 tab 行取代标题行。 */
  primaryTabLabel?: string
  secondaryTab?: {
    label: string
    content: ReactNode
  }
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

function TabButton({
  label,
  active,
  onClick,
}: {
  label: string
  active: boolean
  onClick: () => void
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      onClick={onClick}
      className={cn(
        'relative inline-flex h-11 items-center justify-center text-[16px] transition-colors',
        active ? 'font-semibold text-foreground' : 'text-muted-foreground',
      )}
    >
      <span className="relative inline-flex h-11 items-center">
        {label}
        {active && (
          <span
            aria-hidden
            className="absolute inset-x-0 -bottom-px h-0.5 rounded-full bg-primary"
          />
        )}
      </span>
    </button>
  )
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
  header,
  loading = false,
  searchable = false,
  searchPlaceholder = '搜索',
  searchEmptyText,
  primaryTabLabel,
  secondaryTab,
}: PickerModalProps) {
  const [query, setQuery] = useState('')
  const [activeTab, setActiveTab] = useState<'primary' | 'secondary'>('primary')

  useEffect(() => {
    if (visible) {
      document.body.style.overflow = 'hidden'
      setQuery('')
      setActiveTab('primary')
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible])

  const keyword = query.trim().toLowerCase()
  const searchedItems = useMemo(() => {
    if (!searchable || keyword === '') return items
    return items.filter((item) =>
      [item.label, ...(item.keywords ?? [])].join('\n').toLowerCase().includes(keyword),
    )
  }, [items, keyword, searchable])

  const sortedItems = useMemo(() => {
    if (mode !== 'single' || !selectedId) return searchedItems
    const selected = searchedItems.find((item) => item.id === selectedId)
    const others = searchedItems.filter((item) => item.id !== selectedId)
    return selected ? [selected, ...others] : searchedItems
  }, [searchedItems, selectedId, mode])

  const handleItemClick = (item: PickerItem) => {
    if (item.disabled) return
    if (mode === 'multi') {
      onToggle?.(item)
    } else {
      onSelect?.(item)
      if (closeOnSelect) onClose()
    }
  }

  const isSingleEmpty = mode === 'single' && searchedItems.length === 0
  const isMultiEmpty = mode === 'multi' && searchedItems.length === 0
  const resolvedEmptyText = keyword !== '' && searchEmptyText ? searchEmptyText : emptyText

  const searchBox = searchable ? (
    <div className="shrink-0 px-4 pt-2 pb-2">
      <div className="relative">
        <Search
          size={16}
          className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground"
        />
        <input
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="h-9 w-full rounded-lg bg-muted pl-9 pr-9 text-[15px] outline-none"
        />
        {query !== '' && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={() => setQuery('')}
            className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground active:bg-muted"
          >
            <X size={15} />
          </button>
        )}
      </div>
    </div>
  ) : null

  const listContent = (
    <div className="overflow-auto flex-1">
      {header && <div className="px-4 pt-1">{header}</div>}
      {loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : isSingleEmpty || isMultiEmpty ? (
        <div className="flex flex-col items-center justify-center px-6 py-12 text-center">
          <div className="w-12 h-12 rounded-full bg-muted flex items-center justify-center mb-3">
            <List size={24} className="text-muted-foreground" />
          </div>
          <p className="text-[15px] text-muted-foreground">{resolvedEmptyText}</p>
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
                    <span className="min-w-0 text-scroll">{item.label}</span>
                    {item.badge && (
                      <span className="ml-2 shrink-0 align-[2px] rounded-md bg-emerald-100 px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">
                        {item.badge}
                      </span>
                    )}
                    {item.tag && (
                      <span className="ml-2 max-w-[40%] shrink-0 truncate rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">
                        {item.tag}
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
  )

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
          'absolute bottom-0 left-0 right-0 bg-background rounded-t-2xl transition-transform duration-200 flex flex-col',
          'min-h-[30vh] max-h-[70vh]',
          visible ? 'translate-y-0' : 'translate-y-full',
        )}
        onClick={(e) => e.stopPropagation()}
      >
        {/* 顶部拖动指示条 */}
        <div className="flex justify-center pt-2 pb-1 shrink-0">
          <div className="w-10 h-1 rounded-full bg-muted-foreground/30" />
        </div>

        {secondaryTab ? (
          <div
            role="tablist"
            aria-label={title}
            className="grid grid-cols-2 shrink-0 border-b border-border px-4"
          >
            <TabButton
              label={primaryTabLabel ?? title}
              active={activeTab === 'primary'}
              onClick={() => setActiveTab('primary')}
            />
            <TabButton
              label={secondaryTab.label}
              active={activeTab === 'secondary'}
              onClick={() => setActiveTab('secondary')}
            />
          </div>
        ) : (
          <div className="shrink-0 px-4 py-3">
            <h3 className="text-center text-[17px] font-semibold text-foreground">{title}</h3>
            {description && (
              <p className="mt-1.5 text-center text-[13px] leading-[18px] text-muted-foreground">
                {description}
              </p>
            )}
          </div>
        )}

        {/* 内容区：双 tab 时两个 panel 占同一 grid 内容格，取较高者，切 tab 不改变高度 */}
        <div className={cn('min-h-0 flex-1', secondaryTab ? 'grid grid-cols-1' : 'flex flex-col')}>
          <div
            className={cn(
              'flex min-h-0 flex-1 flex-col',
              secondaryTab && 'col-start-1 row-start-1',
              secondaryTab && activeTab === 'secondary' && 'invisible',
            )}
          >
            {searchBox}
            {listContent}
          </div>

          {secondaryTab && (
            <div
              className={cn(
                'col-start-1 row-start-1 min-h-0 overflow-auto',
                activeTab !== 'secondary' && 'invisible',
              )}
            >
              {secondaryTab.content}
            </div>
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
