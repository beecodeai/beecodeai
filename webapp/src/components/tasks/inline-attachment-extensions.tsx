/**
 * 内联附件节点 —— 评论输入区里「跟着文字走」的图片和文件。
 *
 * 两种节点共用一组 attrs：
 * - atom + inline：在段落里当一个整体，退格整块删除，和 mention 一致；
 * - 只有 status === 'ready' 才序列化成 Markdown（上传中 / 失败不写进正文）；
 * - 上传态和本地缩略图只存在内存里，不落盘、不进 Markdown；
 * - ✕ 用节点视图自带的 deleteNode() 按位置删，不依赖 key。
 *
 * 节点视图要和上传状态机通信（预览 / 重试 / 删除 / 判活），通过一个稳定的
 * actions ref 传进来：回调随渲染更新，但不会重建编辑器。
 */
import { Extension, Node, type NodeViewProps } from '@tiptap/core'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin } from '@tiptap/pm/state'
import { NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react'
import { type RefObject, useEffect, useState } from 'react'
import { getFileIcon } from '@/components/tasks/attachment-utils.js'
import { getFileResourceUrl } from '@/utils/file-resource-url'

export const INLINE_ATTACHMENT_IMAGE = 'attachmentImage'
export const INLINE_ATTACHMENT_FILE = 'attachmentFile'

export type InlineAttachmentStatus = 'ready' | 'uploading' | 'failed' | 'pending'
export type InlineAttachmentKind = 'image' | 'file'

export interface InlineAttachmentAttrs {
  /** 上传状态机的句柄；只有上传态需要，草稿解析出来的节点留空 */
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
  /** 点内容：图片看原图、文件走预览 / 下载面板；anchor 是点中的元素（桌面操作面板用它定位） */
  onPreview: (item: InlineAttachmentPreviewItem, anchor?: HTMLElement | null) => void
  /** 点失败的整条：重试同一个 File。返回 false 表示文件已不在（调用方删掉这一项） */
  onRetry: (key: string) => boolean
  /** 节点消失（退格 / 清空 / 撤销）：中止在途上传、释放 File */
  onRemoved: (key: string) => void
  /** 这个 key 还有没有在途上传；插件用它把「对不上」的 uploading 节点标成失败 */
  isLiveUpload: (key: string) => boolean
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

function FailedLabel() {
  return (
    <>
      <svg
        width="11"
        height="11"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        aria-hidden="true"
      >
        <path d="M12 9v4" />
        <path d="M12 17h.01" />
        <path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0Z" />
      </svg>
      <span className="inline-attachment-failed-label">上传失败 · 重试</span>
    </>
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
        <RemoveButton onRemove={deleteNode} />
      </NodeViewWrapper>
    )
  }

  if (attrs.status === 'failed') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-failed">
        <ClickableBody
          className="inline-attachment-failed-body"
          onActivate={() => {
            if (!attrs.key) return
            const retrying = actions.current?.onRetry(attrs.key)
            if (!retrying) deleteNode()
          }}
        >
          <FailedLabel />
        </ClickableBody>
        <RemoveButton onRemove={deleteNode} />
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
        <RemoveButton onRemove={deleteNode} />
      </NodeViewWrapper>
    )
  }

  if (attrs.status === 'failed') {
    return (
      <NodeViewWrapper as="span" className="inline-attachment inline-attachment-file is-failed">
        <ClickableBody
          className="inline-attachment-failed-body"
          onActivate={() => {
            if (!attrs.key) return
            const retrying = actions.current?.onRetry(attrs.key)
            if (!retrying) deleteNode()
          }}
        >
          <FailedLabel />
          <span className="inline-attachment-file-name">{attrs.name}</span>
        </ClickableBody>
        <RemoveButton onRemove={deleteNode} />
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
 * 节点消失 → 通知上传状态机（中止在途上传、释放 File）。
 *
 * 顺带做一次对账：文档里出现 status=uploading、但上传表已经没有这个 key 的节点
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
      newState.doc.descendants((node, pos) => {
        if (!isInlineAttachmentNode(node)) return
        const attrs = node.attrs as InlineAttachmentAttrs
        if (actions?.isLiveUpload(attrs.key ?? '')) return
        if (attrs.status === 'pending') {
          // 撤销恢复的 pending 已经不在标注里，也不会再上传：直接收口，不能停在“可发送但会被丢掉”
          stalePending.push({ pos, size: node.nodeSize })
          return
        }
        if (attrs.status !== 'uploading') return
        stale.push({ pos, attrs })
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

  return [image, file, Reconcile.configure({ runtime })]
}
