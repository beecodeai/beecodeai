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

import { Check, ChevronDown, ChevronUp, List, Loader2, Search, X } from 'lucide-react'
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { installPickerAnchorCapture, takePickerAnchor } from '@/components/picker-anchor'
import { Button } from '@/components/ui/index.js'
import { Modal } from '@/components/ui/modal'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useIsDesktop } from '@/hooks/use-media-query'
import { cn } from '@/lib/utils'
import { pushOverlayBackHandler } from '@/navigation/overlay-back'

// 记录「产生这次点击的元素」，桌面浮层贴住它展开（见 picker-anchor.ts）。
installPickerAnchorCapture()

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

/**
 * 可折叠分组（任务 44474）。
 *
 * 每个分组一个标题行，默认展开由 defaultExpanded 决定；搜索时只保留有命中的组，
 * 组标题变成静态文字并强制展开，避免把搜索结果藏在收起状态里。
 */
export interface PickerGroup {
  key: string
  title: string
  items: PickerItem[]
  /** 弹层每次打开时的默认展开状态；不传按收起处理。 */
  defaultExpanded?: boolean
}

interface PickerCommonProps {
  visible: boolean
  title: string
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
  /** 列表上方的附加行；传 content 时不渲染（自定义内容自带结构）。 */
  header?: ReactNode
  /** 选项异步加载中；默认 false（不改变既有选择器行为）。 */
  loading?: boolean
  searchable?: boolean
  searchPlaceholder?: string
  searchEmptyText?: string
  /** 禁用行样式：dim 为共享默认（整行降透明度）；readable 为可读禁用（#999 文字，repo 使用）。 */
  disabledTone?: 'dim' | 'readable'
  /** 双 tab：第一个 tab 是列表，第二个渲染 secondaryTab.content；提供后 tab 行取代标题行。 */
  primaryTabLabel?: string
  secondaryTab?: {
    label: string
    content: ReactNode
  }
  /**
   * 完全自定义内容：自带 tab / 搜索 / 行结构，PickerModal 只提供外壳
   * （标题与说明、手机底部面板、桌面贴锚点浮层 / 无锚点 512 对话框、z-60 portal、返回键）。
   * 传了就跳过内置搜索框、列表和底部确认；与 items / groups 互斥（见 PickerModalProps）。
   */
  content?: ReactNode
  /**
   * 桌面关闭时的焦点回收（有锚点浮层 / 无锚点对话框都透传）。
   * 手机面板没有焦点作用域：不移动焦点、也不回调（等价于「手机不回焦、不弹软键盘」）。
   */
  onCloseAutoFocus?: (event: Event) => void
  /**
   * 桌面浮层的锚点（触发元素）。
   *
   * 桌面（≥768）有锚点 → 贴着触发元素展开 Popover；没有锚点 → 512 居中对话框。
   * 手机始终是原来的底部面板，不用浮层（触屏上小浮层难点、也放不下）。
   */
  anchorRef?: React.RefObject<HTMLElement | null>
  /**
   * 桌面强制用 512 居中对话框（不用贴字段浮层）。
   *
   * 有搜索 / 分组 / tab / 行内动作的「富选择器」必须传：用户此刻是看清再选，不是点一下就走。
   * 判断标准是内容形态，不是「有没有锚点」——带锚点打开也必须走对话框。
   * 纯列表（团队、负责人、模型等）不传，仍贴触发器展开。
   */
  desktopDialog?: boolean
}

/** 候选列表与自定义内容互斥：两套列表入口只会让调用方纠结走哪套。 */
type PickerCandidates =
  | { content: ReactNode; items?: never; groups?: never }
  | { content?: never; items?: PickerItem[]; groups?: PickerGroup[] }

export type PickerModalProps = PickerCommonProps & PickerCandidates

function RadioIndicator({ checked, muted = false }: { checked: boolean; muted?: boolean }) {
  // readable 禁用行即使“已选”也用浅灰圈：选中态由右侧「当前 / 当前任务」说明表达。
  if (muted) {
    return <div className="w-5 h-5 rounded-full border-2 border-[#d1d5db] shrink-0" />
  }
  if (checked) {
    return (
      <div className="w-5 h-5 rounded-full border-2 border-primary flex items-center justify-center shrink-0">
        <div className="w-2.5 h-2.5 rounded-full bg-primary" />
      </div>
    )
  }
  return (
    <div
      className={cn(
        'w-5 h-5 rounded-full border-2 shrink-0',
        muted ? 'border-[#d1d5db]' : 'border-muted-foreground',
      )}
    />
  )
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
  items = [],
  groups,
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
  disabledTone = 'dim',
  primaryTabLabel,
  secondaryTab,
  content,
  anchorRef,
  desktopDialog = false,
  onCloseAutoFocus,
}: PickerModalProps) {
  const desktop = useIsDesktop()
  // 锚点只在「打开沿」取一次：点击处理结束后候选会被清掉，后续渲染不能再取，
  // 否则无锚点打开的对话框会在用户点/输入搜索框后变成贴住输入框的浮层。
  const anchorElementRef = useRef<HTMLElement | null>(null)
  const wasVisibleRef = useRef(false)
  if (!visible) {
    anchorElementRef.current = null
    wasVisibleRef.current = false
  } else if (!wasVisibleRef.current) {
    wasVisibleRef.current = true
    anchorElementRef.current = anchorRef?.current ?? takePickerAnchor()
  }
  // 桌面有锚点 → 贴住触发元素的浮层；桌面无锚点 → 512 居中对话框；手机 → 底部面板。
  const anchored = desktop && !desktopDialog && Boolean(anchorElementRef.current)
  const sheet = !desktop
  const [query, setQuery] = useState('')
  const [activeTab, setActiveTab] = useState<'primary' | 'secondary'>('primary')
  /**
   * 分组展开状态：只记录用户改过默认值的组；没有记录的组回落到
   * group.defaultExpanded。这样数据异步到达时不会把新组全部压成收起，
   * 清空搜索 / 重新打开只需清空 override 就能回到默认。
   */
  const [groupOverrides, setGroupOverrides] = useState<Record<string, boolean>>({})

  useEffect(() => {
    // 只有底部面板锁页面滚动；桌面浮层/对话框由 Radix 自己管。
    if (visible && sheet) {
      document.body.style.overflow = 'hidden'
      setQuery('')
      setActiveTab('primary')
      setGroupOverrides({})
    } else if (visible) {
      setQuery('')
      setActiveTab('primary')
      setGroupOverrides({})
    } else {
      document.body.style.overflow = ''
    }
    return () => {
      document.body.style.overflow = ''
    }
  }, [visible, sheet])

  // 手机底部面板是自建 portal，vaul 不管它：Esc 与 Android 返回键在这里补，
  // 和遮罩点击同一语义（关闭）。
  // 前提：当前调用点都在页面里、下面没有 Radix 层；若将来放进 Modal/Drawer，
  // 这里的 window 冒泡会先关下层，需要改挂 document 捕获或由上层统一分发。
  useEffect(() => {
    if (!visible || !sheet) return
    const offBack = pushOverlayBackHandler(() => onClose())
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      offBack()
      window.removeEventListener('keydown', onKeyDown)
    }
  }, [visible, sheet, onClose])

  const keyword = query.trim().toLowerCase()
  const isGrouped = groups !== undefined
  const searchedItems = useMemo(() => {
    if (!searchable || keyword === '') return items
    return items.filter((item) =>
      [item.label, ...(item.keywords ?? [])].join('\n').toLowerCase().includes(keyword),
    )
  }, [items, keyword, searchable])

  const searchedGroups = useMemo(() => {
    if (!groups) return []
    const source = groups.filter((group) => group.items.length > 0)
    if (!searchable || keyword === '') return source
    return source
      .map((group) => {
        const titleMatches = group.title.toLowerCase().includes(keyword)
        const matched = titleMatches
          ? group.items
          : group.items.filter((item) =>
              [item.label, ...(item.keywords ?? [])].join('\n').toLowerCase().includes(keyword),
            )
        return { ...group, items: matched }
      })
      .filter((group) => group.items.length > 0)
  }, [groups, keyword, searchable])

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

  const isEmpty = isGrouped ? searchedGroups.length === 0 : searchedItems.length === 0
  const resolvedEmptyText = keyword !== '' && searchEmptyText ? searchEmptyText : emptyText

  const clearQuery = () => {
    setQuery('')
    // 清空搜索回默认，不恢复搜索前的手工折叠（任务 44474）。
    setGroupOverrides({})
  }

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
          onChange={(e) => {
            setQuery(e.target.value)
            if (e.target.value.trim() === '') setGroupOverrides({})
          }}
          placeholder={searchPlaceholder}
          aria-label={searchPlaceholder}
          className="h-9 w-full rounded-lg bg-muted pl-9 pr-9 text-[15px] outline-none"
        />
        {query !== '' && (
          <button
            type="button"
            aria-label="清空搜索"
            onClick={clearQuery}
            className="absolute right-2 top-1/2 flex h-6 w-6 -translate-y-1/2 items-center justify-center rounded-full text-muted-foreground active:bg-muted"
          >
            <X size={15} />
          </button>
        )}
      </div>
    </div>
  ) : null

  const renderItem = (item: PickerItem) => {
    const isSelected = mode === 'single' ? item.id === selectedId : selectedIds.includes(item.id)
    const isDisabled = item.disabled ?? false
    const readable = disabledTone === 'readable' && isDisabled
    // 禁用项是「当前项」而不是操作：渲染成静态行，避免做成按钮后要么看着能点、要么焦点停在一个
    // 永远点不动的控件上（选中态由右侧「当前」标签表达）。
    if (isDisabled) {
      return (
        <div
          key={item.id}
          data-picker-disabled="true"
          aria-disabled="true"
          className={cn('w-full px-4 text-left', !readable && 'opacity-40')}
        >
          {renderItemBody(item, isSelected, readable, true)}
        </div>
      )
    }
    return (
      <button
        type="button"
        key={item.id}
        onClick={() => handleItemClick(item)}
        className={cn(
          'w-full text-left px-4 transition-colors active:scale-[0.99]',
          mode === 'single' && item.id === selectedId ? 'bg-accent/50' : 'active:bg-muted',
        )}
      >
        {renderItemBody(item, isSelected, false, false)}
      </button>
    )
  }

  const renderItemBody = (
    item: PickerItem,
    isSelected: boolean,
    readable: boolean,
    isDisabled: boolean,
  ) => (
    <div className="flex items-center gap-3 min-h-[56px] py-3 border-b border-border">
      {mode === 'single' && <RadioIndicator checked={isSelected} muted={readable} />}
      {mode === 'multi' && isSelected && (
        <div className="w-5 h-5 rounded-md bg-primary flex items-center justify-center shrink-0">
          <Check size={14} className="text-primary-foreground" />
        </div>
      )}
      {mode === 'multi' && !isSelected && (
        <div
          className={cn(
            'w-5 h-5 rounded-md border-2 shrink-0',
            readable ? 'border-[#d1d5db]' : 'border-muted-foreground',
          )}
        />
      )}
      <div className="flex-1 min-w-0">
        <div className="flex items-center text-[17px] text-foreground">
          <span className={cn('min-w-0 text-scroll', readable && 'text-[#999]')}>{item.label}</span>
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
          <div
            className={cn(
              'mt-0.5 truncate text-[13px] leading-[18px]',
              readable ? 'text-[#999]' : 'text-muted-foreground',
            )}
          >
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
        <span className="text-[13px] text-primary font-medium shrink-0 ml-2">{selectedLabel}</span>
      )}
    </div>
  )

  const searching = searchable && keyword !== ''

  const renderGroupHeader = (group: PickerGroup, expanded: boolean) => {
    const meta = (
      <span className="ml-3 inline-flex shrink-0 items-center gap-2 text-[12px] leading-[18px] text-[#999]">
        {searching ? `${group.items.length} 个匹配` : `${group.items.length} 个`}
        {!searching &&
          (expanded ? <ChevronUp size={16} aria-hidden /> : <ChevronDown size={16} aria-hidden />)}
      </span>
    )

    if (searching) {
      return (
        <div className="flex min-h-[44px] items-center border-b border-border px-4">
          <span className="min-w-0 flex-1 text-scroll text-[14px] font-medium leading-5 text-foreground">
            {group.title}
          </span>
          {meta}
        </div>
      )
    }

    return (
      <button
        type="button"
        aria-expanded={expanded}
        onClick={() => setGroupOverrides((previous) => ({ ...previous, [group.key]: !expanded }))}
        className="flex min-h-[44px] w-full items-center border-b border-border px-4 text-left transition-colors hover:bg-muted/40 active:bg-muted"
      >
        <span className="min-w-0 flex-1 text-scroll text-[14px] font-medium leading-5 text-foreground">
          {group.title}
        </span>
        {meta}
      </button>
    )
  }

  const listContent = (
    <div className="overflow-auto flex-1">
      {header && <div className="px-4 pt-1">{header}</div>}
      {loading ? (
        <div className="flex items-center justify-center py-12">
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        </div>
      ) : isEmpty ? (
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
      ) : isGrouped ? (
        searchedGroups.map((group) => {
          const expanded =
            searching || (groupOverrides[group.key] ?? group.defaultExpanded ?? false)
          return (
            <div key={group.key}>
              {renderGroupHeader(group, expanded)}
              {expanded && group.items.map(renderItem)}
            </div>
          )
        })
      ) : (
        sortedItems.map(renderItem)
      )}
    </div>
  )

  const tabRow = secondaryTab ? (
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
  ) : null

  const multiFooter =
    mode === 'multi' ? (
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
    ) : null

  // 桌面：贴住触发元素的浮层（Esc / 点外部关闭、焦点回触发器由 Radix 负责）。
  if (anchored) {
    return (
      <Popover
        open={visible}
        onOpenChange={(next) => {
          if (!next) onClose()
        }}
      >
        {/* Radix 的 virtualRef 类型不接受 null，但运行时允许锚点元素被移除。 */}
        <PopoverAnchor virtualRef={anchorElementRef as unknown as React.RefObject<HTMLElement>} />
        <PopoverContent
          className="w-80 max-w-[calc(100vw-32px)] overflow-hidden p-0"
          onCloseAutoFocus={onCloseAutoFocus}
        >
          {content ? (
            <>
              <div className="shrink-0 px-3 pb-2 pt-3">
                <h3 className="text-[14px] font-semibold text-foreground">{title}</h3>
                {description && (
                  <p className="mt-1 text-[12px] leading-[18px] text-muted-foreground">
                    {description}
                  </p>
                )}
              </div>
              {/* 外壳已经因 overflow-hidden 撑到可用高度；这里只做 flex 列，content 决定哪块滚。 */}
              <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{content}</div>
            </>
          ) : (
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {tabRow ?? (
                <div className="shrink-0 px-3 pb-2 pt-3">
                  <h3 className="text-[14px] font-semibold text-foreground">{title}</h3>
                  {description && (
                    <p className="mt-1 text-[12px] leading-[18px] text-muted-foreground">
                      {description}
                    </p>
                  )}
                </div>
              )}
              {searchBox}
              <div className="flex min-h-0 flex-1 flex-col">{listContent}</div>
              {multiFooter}
            </div>
          )}
        </PopoverContent>
      </Popover>
    )
  }

  // 桌面没有锚点：不退回底部面板（桌面不用 bottom sheet），改用 512 居中对话框。
  if (desktop) {
    return (
      <Modal
        open={visible}
        onOpenChange={(next) => {
          if (!next) onClose()
        }}
        variant="content"
        title={title}
        description={description}
        className="max-w-lg"
        bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden px-0 py-0"
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {content ?? (
          <>
            {tabRow}
            {searchBox}
            <div className="flex min-h-0 flex-1 flex-col">{listContent}</div>
            {multiFooter}
          </>
        )}
      </Modal>
    )
  }

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      aria-hidden={!visible}
      className={cn(
        // 必须高于同页其它 bottom sheet（任务详情 Modal 都是 z-50），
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

        {content ? (
          <div className="shrink-0 px-4 py-3">
            <h3 className="text-center text-[17px] font-semibold text-foreground">{title}</h3>
            {description && (
              <p className="mt-1.5 text-center text-[13px] leading-[18px] text-muted-foreground">
                {description}
              </p>
            )}
          </div>
        ) : tabRow ? (
          tabRow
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
        <div
          className={cn(
            'min-h-0 flex-1',
            content ? 'flex flex-col' : secondaryTab ? 'grid grid-cols-1' : 'flex flex-col',
          )}
        >
          {content ?? (
            <>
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
            </>
          )}
        </div>

        {/* 多选模式：底部确认按钮 */}
        {multiFooter}

        {/* 安全区：整个弹层只在这里加一次；不要在容器或列表上重复 padding。 */}
        <div className="shrink-0" style={{ paddingBottom: 'max(var(--safe-area-bottom), 0px)' }} />
      </div>
    </div>,
    document.body,
  )
}
