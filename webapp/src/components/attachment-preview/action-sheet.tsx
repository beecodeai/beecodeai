import type { LucideIcon } from 'lucide-react'
import { Check, Copy, Download, ExternalLink, Eye, Mail, Phone } from 'lucide-react'
import { useRef } from 'react'
import { toast } from 'sonner'
import { getFileIcon } from '@/components/tasks/attachment-utils'
import { Button } from '@/components/ui'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { Modal } from '@/components/ui/modal'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { useClipboard } from '@/hooks/use-clipboard'
import { useIsDesktop } from '@/hooks/use-media-query'
import { errorText } from '@/lib/sdk'
import { enqueueDownload, extractFilename } from '@/plugins/file-download'
import { getFileResourceUrl } from '@/utils/file-resource-url'
import { openAttachment, openLink } from '@/utils/open-link'
import {
  type ActionSheetAction,
  type ActionSheetTarget,
  useActionSheetStore,
} from './action-sheet-store'
import { downloadPreviewFile } from './download-preview-file'
import { buildFileReferenceMarkdown } from './reference-markdown'

const ACTION_META: Record<ActionSheetAction, { label: string; Icon: LucideIcon }> = {
  preview: { label: '预览', Icon: Eye },
  download: { label: '下载', Icon: Download },
  'open-in-browser': { label: '访问网页', Icon: ExternalLink },
  'copy-link': { label: '复制链接', Icon: Copy },
  'copy-reference': { label: '复制引用', Icon: Copy },
  'copy-email': { label: '复制邮箱', Icon: Mail },
  'copy-phone': { label: '复制号码', Icon: Phone },
}

const COPY_ACTIONS = new Set<ActionSheetAction>([
  'copy-link',
  'copy-reference',
  'copy-email',
  'copy-phone',
])

/**
 * 操作面板的外壳：
 * - sheet：手机底部抽屉（现状）；
 * - menu：桌面贴着触发元素的浮层，内容排布与手机底部面板一致（居中标题 + 全宽按钮 + URL 左对齐）；
 * - dialog：桌面程序化打开、没有触发元素时的居中对话框（标题由 Modal 渲染，保持左标题 + 紧凑行）。
 *
 * 为什么 menu 也走全宽按钮：同一个操作面板在手机上是「居中标题 + 全宽按钮」，桌面只把容器
 * 换成贴着链接的浮层；标题 / URL / 按钮的排布两平台一致，用户不用重新学。
 */
type SheetVariant = 'sheet' | 'menu' | 'dialog'

function copyTextFor(target: ActionSheetTarget, action: ActionSheetAction): string {
  if (action === 'copy-email')
    return target.kind === 'link' ? target.href.replace(/^mailto:/i, '').split('?')[0] : ''
  if (action === 'copy-phone')
    return target.kind === 'link' ? target.href.replace(/^tel:/i, '').split('?')[0] : ''
  if (action === 'copy-reference')
    return target.kind === 'file'
      ? buildFileReferenceMarkdown(target.filename, target.attachmentSrc)
      : ''
  return target.kind === 'link' ? target.href : target.attachmentSrc
}

/**
 * App 级单例操作面板：链接分流、文件预览/下载/复制、只读复制。
 *
 * 桌面贴着被点的链接 / 文件行展开浮层；程序化打开（无法预览的文件自动分流，没有触发元素）
 * 用居中对话框；手机仍是底部抽屉。
 */
export function ActionSheet() {
  const target = useActionSheetStore((state) => state.target)
  const anchor = useActionSheetStore((state) => state.anchor)
  const close = useActionSheetStore((state) => state.close)
  const desktop = useIsDesktop()
  const anchorRef = useRef<HTMLElement | null>(null)
  anchorRef.current = anchor

  // 文件的「复制链接」是签名 URL，与「复制引用 / 链接 href」分开维护「已复制」，避免互相点亮。
  const { copy, copied } = useClipboard()
  const { copy: copyFileLink, copied: copiedFileLink } = useClipboard()

  const isCopied = (action: ActionSheetAction) =>
    action === 'copy-link' && target?.kind === 'file' ? copiedFileLink : copied

  const runAction = (action: ActionSheetAction) => {
    if (!target) return
    if (action === 'copy-link' && target.kind === 'file') {
      void getFileResourceUrl(target.attachmentSrc, { filename: target.filename })
        .then((url) => copyFileLink(url))
        .catch((cause) => toast.error(errorText(cause, '文件链接不可用')))
      return
    }
    if (COPY_ACTIONS.has(action)) {
      void copy(copyTextFor(target, action))
      return
    }
    close()
    if (action === 'preview' && target.kind === 'file') {
      void getFileResourceUrl(target.attachmentSrc, { filename: target.filename })
        .then((url) => openAttachment(url))
        .catch((cause) => toast.error(errorText(cause, '文件链接不可用')))
      return
    }
    if (action === 'download' && target.kind === 'file') {
      void downloadPreviewFile(target.attachmentSrc, target.filename).catch((cause) => {
        toast.error(errorText(cause))
      })
      return
    }
    if (action === 'download' && target.kind === 'link') {
      void enqueueDownload({
        url: target.href,
        filename: target.filename ?? extractFilename(target.href),
      }).catch((cause) => toast.error(errorText(cause, '下载失败')))
      return
    }
    if (action === 'open-in-browser' && target.kind === 'link') {
      void openLink(target.href)
    }
  }

  const dialogTitle =
    target?.kind === 'file'
      ? '文件操作'
      : target?.kind === 'link'
        ? target.label?.trim() || '链接'
        : ''

  const body = (variant: SheetVariant) => (
    <>
      {target?.kind === 'link' && (
        <LinkSheetBody
          target={target}
          variant={variant}
          runAction={runAction}
          isCopied={isCopied}
        />
      )}
      {target?.kind === 'file' && (
        <FileSheetBody
          target={target}
          variant={variant}
          runAction={runAction}
          isCopied={isCopied}
        />
      )}
    </>
  )

  // 桌面：有触发元素就贴着它展开；没有触发元素（程序化打开）用居中对话框，不用 bottom sheet。
  if (desktop && anchor) {
    return (
      <Popover
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) close()
        }}
      >
        {/* Radix 的 virtualRef 类型不接受 null，但运行时允许触发元素被移除。 */}
        <PopoverAnchor virtualRef={anchorRef as unknown as React.RefObject<HTMLElement>} />
        {/*
          动作面板最多 4 个动作（preview + download + copy-link + copy-reference），
          320px 装不下（约 332px）会裁掉最后一个按钮；按可用高度撑开，上限 512。
        */}
        <PopoverContent className="w-80 max-h-[min(32rem,var(--radix-popover-content-available-height))] p-0">
          {target && body('menu')}
        </PopoverContent>
      </Popover>
    )
  }

  if (desktop) {
    return (
      <Modal
        open={target !== null}
        onOpenChange={(open) => {
          if (!open) close()
        }}
        variant="content"
        title={dialogTitle}
        className="max-w-md"
      >
        {target && body('dialog')}
      </Modal>
    )
  }

  return (
    <Drawer open={target !== null} onOpenChange={(open) => !open && close()}>
      <DrawerContent aria-describedby={undefined}>{target && body('sheet')}</DrawerContent>
    </Drawer>
  )
}

function SheetTitle({ variant, title }: { variant: SheetVariant; title: string }) {
  if (variant === 'sheet') {
    return (
      <DrawerHeader className="pb-2">
        <DrawerTitle className="truncate text-center">{title}</DrawerTitle>
      </DrawerHeader>
    )
  }
  if (variant === 'dialog') return null
  return (
    <div className="px-4 pb-2 pt-4">
      <h3 className="truncate text-center text-lg font-semibold text-foreground">{title}</h3>
    </div>
  )
}

function LinkSheetBody({
  target,
  variant,
  runAction,
  isCopied,
}: {
  target: Extract<ActionSheetTarget, { kind: 'link' }>
  variant: SheetVariant
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const title = target.label?.trim() || '链接'
  const copied = isCopied('copy-link')
  // 程序化打开的 content 对话框保持紧凑行；贴锚浮层与手机底部面板同一排布。
  const compact = variant === 'dialog'
  if (target.actions.length === 1 && target.actions[0] === 'copy-link') {
    return (
      <>
        <SheetTitle variant={variant} title={title} />
        <div
          className={
            compact ? 'flex items-center gap-3 px-3 py-2' : 'flex items-center gap-3 px-4 pb-4'
          }
        >
          <span className="min-w-0 flex-1 break-all text-sm text-muted-foreground">
            {target.href}
          </span>
          <button
            type="button"
            aria-label={copied ? '已复制' : '复制链接'}
            onClick={() => runAction('copy-link')}
            className="flex size-10 shrink-0 items-center justify-center rounded-full bg-primary/10 text-primary transition-all active:scale-95"
          >
            {copied ? <Check size={18} /> : <Copy size={18} />}
          </button>
        </div>
      </>
    )
  }

  return (
    <>
      <SheetTitle variant={variant} title={title} />
      <div
        className={
          compact
            ? 'mx-1 mb-1 rounded-lg bg-muted/30 px-3 py-2 text-[12px] break-all text-muted-foreground'
            : 'mx-4 mb-3 rounded-lg bg-muted/30 px-3 py-2.5 text-[13px] break-all text-muted-foreground'
        }
      >
        {target.href}
      </div>
      <ActionList
        actions={target.actions}
        variant={compact ? 'menu' : 'sheet'}
        runAction={runAction}
        isCopied={isCopied}
      />
    </>
  )
}

function FileSheetBody({
  target,
  variant,
  runAction,
  isCopied,
}: {
  target: Extract<ActionSheetTarget, { kind: 'file' }>
  variant: SheetVariant
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const Icon = getFileIcon(target.filename)
  // 程序化打开的 content 对话框保持紧凑行；贴锚浮层与手机底部面板同一排布。
  const compact = variant === 'dialog'
  return (
    <>
      <SheetTitle variant={variant} title="文件操作" />
      <div
        className={
          compact ? 'flex items-center gap-3 px-3 py-2' : 'flex items-center gap-3 px-4 py-3'
        }
      >
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
          <Icon className="size-5 text-primary" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 break-all text-[15px]">{target.filename}</span>
      </div>
      <ActionList
        actions={target.actions}
        variant={compact ? 'menu' : 'sheet'}
        runAction={runAction}
        isCopied={isCopied}
      />
    </>
  )
}

/** 每个 Sheet 的主动作：预览 / 打开优先，其次下载、复制。 */
function primaryAction(actions: ActionSheetAction[]): ActionSheetAction {
  if (actions.includes('preview')) return 'preview'
  if (actions.includes('open-in-browser')) return 'open-in-browser'
  if (actions.includes('download')) return 'download'
  if (actions.includes('copy-email')) return 'copy-email'
  if (actions.includes('copy-phone')) return 'copy-phone'
  return actions[0] ?? 'copy-link'
}

function ActionList({
  actions,
  variant,
  runAction,
  isCopied,
}: {
  actions: ActionSheetAction[]
  variant: 'sheet' | 'menu'
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const primary = primaryAction(actions)
  // 主按钮在前、次要按钮在后（同一判据 primaryAction 只留一处）
  const ordered = [primary, ...actions.filter((action) => action !== primary)]

  if (variant === 'menu') {
    return (
      <div className="flex flex-col gap-0.5 px-1 pb-1">
        {ordered.map((action) => {
          const { label, Icon } = ACTION_META[action]
          const isCopy = COPY_ACTIONS.has(action)
          const copied = isCopied(action)
          return (
            <button
              key={action}
              type="button"
              onClick={() => runAction(action)}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[14px] text-foreground transition-colors hover:bg-muted [&_svg]:shrink-0"
            >
              {isCopy && copied ? <Check size={16} /> : <Icon size={16} />}
              <span className="min-w-0 flex-1 truncate">{isCopy && copied ? '已复制' : label}</span>
            </button>
          )
        })}
      </div>
    )
  }

  return (
    <div className="flex flex-col gap-2 px-4 pb-4">
      {ordered.map((action) => {
        const { label, Icon } = ACTION_META[action]
        const isCopy = COPY_ACTIONS.has(action)
        const copied = isCopied(action)
        return (
          <Button
            key={action}
            type="button"
            size="lg"
            variant={action === primary ? 'primary' : 'secondary'}
            onClick={() => runAction(action)}
            className="w-full gap-2"
          >
            {isCopy && copied ? <Check size={18} /> : <Icon size={18} />}
            <span>{isCopy && copied ? '已复制' : label}</span>
          </Button>
        )
      })}
    </div>
  )
}
