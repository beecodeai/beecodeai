import * as PopoverPrimitive from '@radix-ui/react-popover'
import { Check, Copy, ExternalLink, MoreHorizontal, RotateCw } from 'lucide-react'
import { useState } from 'react'
import { useClipboard } from '@/hooks/use-clipboard'
import { cn } from '@/lib/utils'
import { openLink } from '@/utils/open-link'
import { AttachmentPreviewToolbar } from './attachment-preview-toolbar'
import { MenuButton } from './preview-menu-button'
import type { AttachmentPreviewTarget } from './types'

type UrlPreviewTarget = Extract<AttachmentPreviewTarget, { kind: 'url' }>

interface UrlPreviewContentProps {
  target: UrlPreviewTarget
  onClose: () => void
  nested?: boolean
}

/** 域名（含端口）；地址解析不出来时返回空串，标题区退回显示原始地址。 */
function hostOf(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return ''
  }
}

/** 去掉协议与结尾斜杠后比较：判断链接文字是不是只是把地址又写了一遍。 */
function sameAddress(a: string, b: string): boolean {
  const normalize = (value: string) =>
    value
      .trim()
      .replace(/^https?:\/\//i, '')
      .replace(/\/+$/, '')
      .toLowerCase()
  const left = normalize(a)
  return left !== '' && left === normalize(b)
}

/**
 * 外链的应用内预览。
 *
 * 标题区固定两行：主标题是 Markdown 锚文本（用户刚点的那句话），副标题是域名。
 * 网页自己的 title 取不到——跨域 iframe 读不到 contentDocument，所以不用它。
 *
 * sandbox 是这里唯一的安全边界：外站不会下发我们的 CSP，客户端不设就没人设。
 * - allow-scripts / allow-forms / allow-modals / allow-popups：正常页面行为，缺了会莫名没反应。
 * - allow-same-origin：跨域页面保留它自己的源才有 cookie 与 localStorage（登录态、本地草稿）；
 *   它读不到本应用的源。
 * - 不给 allow-top-navigation：页面不能把整个 App 顶掉。
 * 附件预览不共用这套 flag：那边的边界是服务端的 CSP sandbox（不透明源），两边信任模型不同。
 */
export function UrlPreviewContent({ target, onClose, nested }: UrlPreviewContentProps) {
  const [reloadKey, setReloadKey] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const host = hostOf(target.url)
  const label = target.label?.trim() ?? ''
  const hostOnly = label === '' || sameAddress(label, host) || sameAddress(label, target.url)
  const primary = hostOnly ? host || target.url : label
  const secondary = hostOnly ? null : host || null

  const refresh = () => {
    setLoaded(false)
    setReloadKey((current) => current + 1)
  }

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <AttachmentPreviewToolbar
        title={primary}
        onClose={onClose}
        nested={nested}
        titleContent={
          <div className="min-w-0 text-center">
            <div className="truncate text-sm font-semibold">{primary}</div>
            {secondary && <div className="truncate text-xs text-muted-foreground">{secondary}</div>}
          </div>
        }
        actionSlots={2}
        actions={<UrlPreviewActions url={target.url} onClose={onClose} onRefresh={refresh} />}
      />
      <div data-capture-region className="relative flex min-h-0 flex-1 bg-white">
        <iframe
          key={reloadKey}
          src={target.url}
          title={primary}
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals"
          className="h-full w-full border-0"
          onLoad={() => setLoaded(true)}
        />
        {!loaded && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center bg-white text-sm text-muted-foreground">
            加载中...
          </div>
        )}
      </div>
    </div>
  )
}

function UrlPreviewActions({
  url,
  onClose,
  onRefresh,
}: {
  url: string
  onClose: () => void
  onRefresh: () => void
}) {
  const { copy, copied } = useClipboard()
  const [menuOpen, setMenuOpen] = useState(false)

  return (
    <div className="flex items-center">
      <button
        type="button"
        onClick={onRefresh}
        className="flex size-9 items-center justify-center rounded-full text-slate-700 transition-all active:scale-95 hover:bg-slate-100"
        aria-label="刷新"
      >
        <RotateCw size={18} />
      </button>
      <PopoverPrimitive.Root open={menuOpen} onOpenChange={setMenuOpen}>
        <PopoverPrimitive.Trigger asChild>
          <button
            type="button"
            className={cn(
              'flex size-9 items-center justify-center rounded-full text-slate-700 transition-all active:scale-95',
              menuOpen ? 'bg-slate-100' : 'hover:bg-slate-100',
            )}
            aria-label="更多操作"
          >
            <MoreHorizontal size={18} />
          </button>
        </PopoverPrimitive.Trigger>
        <PopoverPrimitive.Content
          align="end"
          sideOffset={8}
          className="z-[60] w-44 rounded-lg bg-white p-1.5 shadow-lg ring-1 ring-black/5"
        >
          <MenuButton
            onClick={() => {
              onClose()
              void openLink(url)
            }}
          >
            <ExternalLink size={16} className="shrink-0 text-slate-400" />
            <span>访问网页</span>
          </MenuButton>
          <MenuButton closeOnClick={false} onClick={() => void copy(url)}>
            {copied ? <Check size={16} /> : <Copy size={16} />}
            <span>{copied ? '已复制' : '复制链接'}</span>
          </MenuButton>
        </PopoverPrimitive.Content>
      </PopoverPrimitive.Root>
    </div>
  )
}
