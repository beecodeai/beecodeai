/**
 * 内联附件节点 —— 输入区里「跟着文字走」的图片和文件。
 *
 * 两种节点共用一组 attrs：
 * - atom + inline：在段落里当一个整体，退格整块删除，和 mention 一致；
 * - 只有 status === 'ready' 才序列化成 Markdown（上传中 / 失败不写进正文）；
 * - 上传态和本地缩略图只存在内存里，不落盘、不进 Markdown；
 * - 节点上只放状态：上传中 = 缩略图 / 文件名 + 转圈，失败 = 浅红卡 + 警告三角，
 *   就绪 = 正式节点 + ✕。上传中和失败不放大按钮，操作都在点开的详情层里。
 *
 * 节点视图要和上传登记表通信（预览 / 打开详情 / 判活 / 位置），通过一个稳定的
 * actions ref 传进来：回调随渲染更新，但不会重建编辑器。
 */
import { Extension, Node, type NodeViewProps } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin } from '@tiptap/pm/state'
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import { type RefObject, useEffect, useState } from 'react'
import { getFileIcon } from '@/components/tasks/attachment-utils.js'
import { getFileResourceUrl } from '@/utils/file-resource-url'
import { shouldConvertPastedText } from './long-text-paste.js'

export const INLINE_ATTACHMENT_IMAGE = 'attachmentImage'
export const INLINE_ATTACHMENT_FILE = 'attachmentFile'

export type InlineAttachmentStatus = 'ready' | 'uploading' | 'failed' | 'pending'
export type InlineAttachmentKind = 'image' | 'file'

export interface InlineAttachmentAttrs {
  /** 上传登记表的句柄；只有上传态需要，草稿解析出来的节点留空 */
  key: string | null
  /** 原始文件名，展示用；写进 Markdown 前过 sanitizeLinkText */
  name: string
  /** mention://attachment/<id>.<ext>；上传完成前为 null */
  src: string | null
  status: InlineAttachmentStatus
  /** 本地缩略图 data URL，不落盘、不写进 Markdown */
  preview: string | null
  /** 预览入口的来源 canonical 引用；标注替换后仍指向原图，用于复用同一节点 */
  sourceRef?: string | null
}

export interface InlineAttachmentPreviewItem {
  src: string
  name: string
  type: InlineAttachmentKind
  /** 已解析的展示地址；文件不需要 */
  url?: string
  /** 节点的 key（草稿内联项才有）；点击接管 / 替换时用来定位节点 */
  key?: string
}

export interface InlineAttachmentActions {
  /** 点就绪的图 / 文件：图片看原图、文件走预览 / 下载面板 */
  onPreview: (item: InlineAttachmentPreviewItem, anchor?: HTMLElement | null) => void
  /** 点上传中 / 失败的整块：打开详情层（进度 / 原始错误 / 取消 / 重试 / 移除） */
  onOpenDetail?: (key: string) => void
  /** 节点消失（退格 / 清空 / 撤销）：中止在途上传、释放 File */
  onRemoved: (key: string) => void
  /** 每次文档事务后回写位置：占位之前的内容长度（文字字符 + 每个内联节点算 1） */
  onAnchored?: (key: string, anchor: number) => void
  /** 这个 key 还有没有在途上传；插件用它把「对不上」的 uploading 节点标成失败 */
  isLiveUpload: (key: string) => boolean
  /** 长文本粘贴：返回 true 表示已拦截（转附件），false 交给默认粘贴 */
  onLongTextPaste?: (text: string) => boolean
}

export interface InlineAttachmentRuntime {
  actions: RefObject<InlineAttachmentActions | null>
}

const attachmentAttributes = {
  key: { default: null },
  name: { default: '' },
  src: { default: null },
  status: { default: 'ready' },
  preview: { default: null },
  /** 预览入口的来源 canonical 引用；标注替换后不变 */
  sourceRef: { default: null },
}

// ── 展示地址解析 ────────────────────────────────────────────────
// 草稿恢复出来的图只有 ref，要换一次签名地址；按 ref 缓存，避免反复取。
const accessUrlCache = new Map<string, Promise<string>>()

function resolveAccessUrl(src: string): Promise<string> {
  const cached = accessUrlCache.get(src)
  if (cached) return cached
  const pending = getFileResourceUrl(src)
  accessUrlCache.set(src, pending)
  pending.catch(() => accessUrlCache.delete(src))
  return pending
}

function RemoveButton({ onRemove }: { onRemove: () => void }) {
  return (
    <span
      className="inline-attachment-remove"
      role="button"
      tabIndex={-1}
      aria-label="移除"
      // 只在 mousedown 上挡默认（防 ProseMirror 抢焦点）。
      // 不能在 touchstart 上 preventDefault：Chromium 会因此吞掉合成 click，
      // 真机上点 ✕ / 点图就没有任何反应（Playwright CDP 触摸事件可复现）。
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onRemove()
      }}
    >
      <svg
        width="8"
        height="8"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2.6"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    </span>
  )
}

/** 上传中只用转圈表示：不显示百分比，图片上盖遮罩、文件条内放在名字后面 */
function UploadSpinner() {
  return <span className="inline-attachment-spinner" role="img" aria-label="上传中" />
}

/**
 * 失败：沿用旧版警告三角（不用红底圆形感叹号）。
 * 位置和转圈一致——图片在缩略图正中，文件在文件名右侧。
 */
function FailedWarn({ size = 11 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      aria-hidden="true"
      role="img"
      aria-label="上传失败"
    >
      <path d="M12 9v4" />
      <path d="M12 17h.01" />
      <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
    </svg>
  )
}

/** 可点的整体：鼠标按下时挡住 ProseMirror 的默认行为，触摸交给合成 click */
function ClickableBody({
  className,
  label,
  onActivate,
  children,
}: {
  className: string
  label?: string
  onActivate: (event: React.MouseEvent<HTMLElement>) => void
  children: React.ReactNode
}) {
  return (
    <span
      className={className}
      role="button"
      tabIndex={-1}
      aria-label={label}
      onMouseDown={(event) => event.preventDefault()}
      onClick={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onActivate(event)
      }}
    >
      {children}
    </span>
  )
}

function InlineAttachmentImageView({
  node,
  deleteNode,
  runtime,
}: NodeViewProps & { runtime: InlineAttachmentRuntime }) {
  const attrs = node.attrs as InlineAttachmentAttrs
  const actions = runtime.actions
  const [resolved, setResolved] = useState<string | null>(null)
  const preview = attrs.preview
  const src = attrs.src

  useEffect(() => {
    if (preview || !src) return
    let active = true
    resolveAccessUrl(src).then(
      (url) => {
        if (active) setResolved(url)
      },
      () => {
        if (active) setResolved(null)
      },
    )
    return () => {
      active = false
    }
  }, [preview, src])

  const displayUrl = preview ?? resolved

  if (attrs.status === 'uploading') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-image is-uploading">
        <span className="inline-attachment-image-body">
          {displayUrl ? (
            <img src={displayUrl} alt="" className="inline-attachment-thumb" />
          ) : (
            <span className="inline-attachment-placeholder" />
          )}
          <span className="inline-attachment-uploading-overlay">
            <UploadSpinner />
          </span>
        </span>
      </NodeViewWrapper>
    )
  }

  if (attrs.status === 'failed') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-image is-failed">
        <ClickableBody
          className="inline-attachment-image-body"
          label={attrs.name ? `${attrs.name} 上传失败，查看详情` : '上传失败，查看详情'}
          onActivate={() => {
            if (attrs.key) actions.current?.onOpenDetail?.(attrs.key)
          }}
        >
          {displayUrl ? (
            <img src={displayUrl} alt={attrs.name} className="inline-attachment-thumb" />
          ) : (
            <span className="inline-attachment-placeholder" />
          )}
          <span className="inline-attachment-failed-overlay">
            <FailedWarn size={12} />
          </span>
        </ClickableBody>
      </NodeViewWrapper>
    )
  }

  return (
    <NodeViewWrapper as="span" className="inline-attachment inline-attachment-image">
      <ClickableBody
        className="inline-attachment-image-body"
        label={attrs.name || '图片'}
        onActivate={(event) => {
          if (!displayUrl || !src) return
          actions.current?.onPreview(
            {
              src,
              name: attrs.name,
              type: 'image',
              url: displayUrl,
              key: attrs.key ?? undefined,
            },
            event.currentTarget,
          )
        }}
      >
        {displayUrl ? (
          <img
            src={displayUrl}
            alt={attrs.name}
            className="inline-attachment-thumb"
            onError={() => setResolved(null)}
          />
        ) : (
          <span className="inline-attachment-placeholder">
            <svg
              width="13"
              height="13"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="9" cy="9" r="2" />
              <path d="m21 15-3.086-3.086a2 2 0 0 0-2.828 0L6 21" />
            </svg>
          </span>
        )}
      </ClickableBody>
      <RemoveButton onRemove={deleteNode} />
    </NodeViewWrapper>
  )
}

function InlineAttachmentFileView({
  node,
  deleteNode,
  runtime,
}: NodeViewProps & { runtime: InlineAttachmentRuntime }) {
  const attrs = node.attrs as InlineAttachmentAttrs
  const actions = runtime.actions
  const Icon = getFileIcon(attrs.name)

  const icon = (
    <span className="inline-attachment-file-icon">
      <Icon size={12} aria-hidden="true" />
    </span>
  )

  if (attrs.status === 'uploading') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-file is-uploading">
        {icon}
        <span className="inline-attachment-file-name">{attrs.name}</span>
        <span className="inline-attachment-file-spinner">
          <UploadSpinner />
        </span>
      </NodeViewWrapper>
    )
  }

  if (attrs.status === 'failed') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-file is-failed">
        <ClickableBody
          className="inline-attachment-file-body"
          label={`${attrs.name} 上传失败，查看详情`}
          onActivate={() => {
            if (attrs.key) actions.current?.onOpenDetail?.(attrs.key)
          }}
        >
          {icon}
          <span className="inline-attachment-file-name">{attrs.name}</span>
          <span className="inline-attachment-file-spinner">
            <FailedWarn size={12} />
          </span>
        </ClickableBody>
      </NodeViewWrapper>
    )
  }

  return (
    <NodeViewWrapper as="span" className="inline-attachment inline-attachment-file">
      <ClickableBody
        className="inline-attachment-file-body"
        label={attrs.name}
        onActivate={(event) => {
          if (!attrs.src) return
          actions.current?.onPreview(
            { src: attrs.src, name: attrs.name, type: 'file' },
            event.currentTarget,
          )
        }}
      >
        {icon}
        <span className="inline-attachment-file-name">{attrs.name}</span>
      </ClickableBody>
      <RemoveButton onRemove={deleteNode} />
    </NodeViewWrapper>
  )
}

export function isInlineAttachmentType(name: string | undefined): boolean {
  return name === INLINE_ATTACHMENT_IMAGE || name === INLINE_ATTACHMENT_FILE
}

function isInlineAttachmentNode(node: PMNode): boolean {
  return isInlineAttachmentType(node.type.name)
}

/**
 * 把「节点前的内容长度」规整到空白边界：向左吃掉紧邻的空格 / 制表符。
 *
 * 序列化正文时会裁掉图片前后的行尾空格，如果直接按字符数存位置，回来插回时就会
 * 偏一个空格。两侧都用「上一个非空白字符之后」这个边界，偏移就一致了。
 */
function offsetAtWordBoundary(doc: PMNode, pos: number, offset: number): number {
  let nextPos = pos
  let nextOffset = offset
  while (nextPos > 0) {
    const before = doc.textBetween(nextPos - 1, nextPos, '')
    if (before !== ' ' && before !== '\t') break
    nextPos -= 1
    nextOffset -= 1
  }
  return nextOffset
}

/** 文档里所有内联附件的 key */
function collectKeys(doc: PMNode): Set<string> {
  const keys = new Set<string>()
  doc.descendants((node) => {
    if (!isInlineAttachmentNode(node)) return
    const key = node.attrs.key
    if (typeof key === 'string' && key) keys.add(key)
  })
  return keys
}

/**
 * 节点消失 → 通知上传登记表（中止在途上传、释放 File）；顺带回写每个节点的位置。
 *
 * 位置（anchor）= 占位之前的内容长度，按文档坐标数：每个文字字符算 1，每个内联节点
 * （mention / 附件 / 硬换行）也算 1。不用 ProseMirror 的 position：它把段落边界、节点
 * 开闭都算进去，正文重新解析成文档后会对不上。文档坐标在「解析 → 序列化」之间稳定。
 *
 * 顺带做一次对账：文档里出现 status=uploading、但登记表已经没有这个 key 的节点
 * （撤销 / 重做恢复出来的旧状态），直接标成 failed，让它可重试或可删掉，而不是
 * 永久挡着发送。
 *
 * 对账那次事务必须带 addToHistory:false —— proseMirror history 对本事务和插件
 * append 的事务各判断一次，否则撤销会把 failed 翻回 uploading、插件又标回 failed。
 */
function createReconcilePlugin(runtime: InlineAttachmentRuntime) {
  return new Plugin({
    appendTransaction: (transactions, oldState, newState) => {
      if (transactions.length === 0) return null
      const actions = runtime.actions.current
      const before = collectKeys(oldState.doc)
      const after = collectKeys(newState.doc)
      for (const key of before) {
        if (!after.has(key)) actions?.onRemoved(key)
      }

      const stale: Array<{ pos: number; attrs: InlineAttachmentAttrs }> = []
      const stalePending: Array<{ pos: number; size: number }> = []
      // 一次走完：按文档顺序累计坐标，每个附件节点记下它前面的长度
      let offset = 0
      newState.doc.descendants((node, pos) => {
        if (node.isText) {
          offset += node.nodeSize
          return false
        }
        if (node.isInline) {
          if (isInlineAttachmentNode(node)) {
            const attrs = node.attrs as InlineAttachmentAttrs
            const key = typeof attrs.key === 'string' ? attrs.key : ''
            // 落在空白边界上：正文序列化会裁掉图片前后的行尾空格，按字符数存的位置
            // 回来时会偏一个空格。规整到「上一个非空白字符之后」，两次计算就一致了。
            if (key) {
              actions?.onAnchored?.(key, offsetAtWordBoundary(newState.doc, pos, offset))
            }
            if (!actions?.isLiveUpload(key)) {
              if (attrs.status === 'pending') {
                // 撤销恢复的 pending 已经不在标注里，也不会再上传：直接收口，不能停在“可发送但会被丢掉”
                stalePending.push({ pos, size: node.nodeSize })
              } else if (attrs.status === 'uploading') {
                stale.push({ pos, attrs })
              }
            }
          }
          offset += 1
          return false
        }
        return true
      })
      if (stale.length === 0 && stalePending.length === 0) return null

      const tr = newState.tr
      for (const { pos, size } of stalePending.sort((a, b) => b.pos - a.pos)) {
        tr.delete(pos, pos + size)
      }
      for (const { pos, attrs } of stale) {
        tr.setNodeMarkup(pos, undefined, { ...attrs, status: 'failed' })
      }
      tr.setMeta('addToHistory', false)
      return tr
    },
  })
}

const Reconcile = Extension.create({
  name: 'inlineAttachmentReconcile',
  addProseMirrorPlugins() {
    const runtime = this.options.runtime as InlineAttachmentRuntime
    return [createReconcilePlugin(runtime)]
  },
})

/**
 * 长文本粘贴：ProseMirror 默认会插入原文，React 容器的冒泡 onPaste 在它之后，
 * preventDefault 拦不住。这里在默认粘贴前拦截，交给上传登记表转附件。
 *
 * 含图片时放行：图片仍走现有 React onPaste 链路，避免同一次粘贴两处处理。
 */
function createLongTextPastePlugin(runtime: InlineAttachmentRuntime) {
  return new Plugin({
    props: {
      handlePaste(view, event) {
        if (!view.editable) return false
        const data = event.clipboardData
        if (!data) return false
        const items = data.items ? Array.from(data.items) : []
        if (items.some((item) => item.type.startsWith('image/'))) return false
        const text = data.getData('text/plain')
        if (!text || !shouldConvertPastedText(text)) return false
        return runtime.actions.current?.onLongTextPaste?.(text) ?? false
      },
    },
  })
}

const LongTextPaste = Extension.create({
  name: 'inlineAttachmentLongTextPaste',
  addProseMirrorPlugins() {
    const runtime = this.options.runtime as InlineAttachmentRuntime
    return [createLongTextPastePlugin(runtime)]
  },
})

/** 内联附件需要的全部扩展（开启时追加到编辑器） */
export function createInlineAttachmentExtensions(runtime: InlineAttachmentRuntime) {
  const ImageView = (props: NodeViewProps) => (
    <InlineAttachmentImageView {...props} runtime={runtime} />
  )
  const FileView = (props: NodeViewProps) => (
    <InlineAttachmentFileView {...props} runtime={runtime} />
  )

  const image = Node.create({
    name: INLINE_ATTACHMENT_IMAGE,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes: () => attachmentAttributes,
    parseHTML: () => [{ tag: 'span[data-inline-attachment="attachmentImage"]' }],
    renderHTML: ({ HTMLAttributes }) => [
      'span',
      { ...HTMLAttributes, 'data-inline-attachment': INLINE_ATTACHMENT_IMAGE },
    ],
    addNodeView: () => ReactNodeViewRenderer(ImageView),
  })

  const file = Node.create({
    name: INLINE_ATTACHMENT_FILE,
    group: 'inline',
    inline: true,
    atom: true,
    selectable: true,
    addAttributes: () => attachmentAttributes,
    parseHTML: () => [{ tag: 'span[data-inline-attachment="attachmentFile"]' }],
    renderHTML: ({ HTMLAttributes }) => [
      'span',
      { ...HTMLAttributes, 'data-inline-attachment': INLINE_ATTACHMENT_FILE },
    ],
    addNodeView: () => ReactNodeViewRenderer(FileView),
  })

  return [image, file, Reconcile.configure({ runtime }), LongTextPaste.configure({ runtime })]
}
