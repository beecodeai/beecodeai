import type { LucideIcon } from 'lucide-react'
import { Check, Copy, Download, ExternalLink, Eye, Mail, Phone } from 'lucide-react'
import { toast } from 'sonner'
import { getFileIcon } from '@/components/tasks/attachment-utils'
import { Button } from '@/components/ui'
import { Drawer, DrawerContent, DrawerHeader, DrawerTitle } from '@/components/ui/drawer'
import { useClipboard } from '@/hooks/use-clipboard'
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

/** App 级单例操作 Sheet：链接分流、文件预览/下载/复制、只读复制。 */
export function ActionSheet() {
  const target = useActionSheetStore((state) => state.target)
  const close = useActionSheetStore((state) => state.close)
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

  return (
    <Drawer open={target !== null} onOpenChange={(open) => !open && close()}>
      <DrawerContent aria-describedby={undefined}>
        {target?.kind === 'link' && (
          <LinkSheetBody target={target} runAction={runAction} isCopied={isCopied} />
        )}
        {target?.kind === 'file' && (
          <FileSheetBody target={target} runAction={runAction} isCopied={isCopied} />
        )}
      </DrawerContent>
    </Drawer>
  )
}

function LinkSheetBody({
  target,
  runAction,
  isCopied,
}: {
  target: Extract<ActionSheetTarget, { kind: 'link' }>
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const title = target.label?.trim() || '链接'
  const copied = isCopied('copy-link')
  if (target.actions.length === 1 && target.actions[0] === 'copy-link') {
    return (
      <>
        <DrawerHeader className="pb-2">
          <DrawerTitle className="truncate text-center">{title}</DrawerTitle>
        </DrawerHeader>
        <div className="flex items-center gap-3 px-4 pb-4">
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
      <DrawerHeader className="pb-2">
        <DrawerTitle className="truncate text-center">{title}</DrawerTitle>
      </DrawerHeader>
      <div className="mx-4 mb-3 rounded-lg bg-muted/30 px-3 py-2.5 text-[13px] break-all text-muted-foreground">
        {target.href}
      </div>
      <ActionList actions={target.actions} runAction={runAction} isCopied={isCopied} />
    </>
  )
}

function FileSheetBody({
  target,
  runAction,
  isCopied,
}: {
  target: Extract<ActionSheetTarget, { kind: 'file' }>
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const Icon = getFileIcon(target.filename)
  return (
    <>
      <DrawerHeader className="pb-2">
        <DrawerTitle className="text-center">文件操作</DrawerTitle>
      </DrawerHeader>
      <div className="flex items-center gap-3 px-4 py-3">
        <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
          <Icon className="size-5 text-primary" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 break-all text-[15px]">{target.filename}</span>
      </div>
      <ActionList actions={target.actions} runAction={runAction} isCopied={isCopied} />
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
  runAction,
  isCopied,
}: {
  actions: ActionSheetAction[]
  runAction: (action: ActionSheetAction) => void
  isCopied: (action: ActionSheetAction) => boolean
}) {
  const primary = primaryAction(actions)
  // 主按钮在前、次要按钮在后（同一判据 primaryAction 只留一处）
  const ordered = [primary, ...actions.filter((action) => action !== primary)]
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
