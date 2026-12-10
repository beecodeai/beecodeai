/**
 * MentionEditor — TipTap-based rich text editor with @mention support
 *
 * Features:
 * - @ mention trigger via external PickerModal (not inline dropdown)
 * - Inline mention chips (blue badges)
 * - Markdown serialization for backward compatibility
 * - Integration with existing draft store
 */

import { Extension, mergeAttributes } from '@tiptap/core'
import Mention, { type MentionOptions } from '@tiptap/extension-mention'
import { Placeholder } from '@tiptap/extensions'
import type { Node as PMNode } from '@tiptap/pm/model'
import { Plugin } from '@tiptap/pm/state'
import { type Editor, EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import {
  createInlineAttachmentExtensions,
  INLINE_ATTACHMENT_FILE,
  INLINE_ATTACHMENT_IMAGE,
  type InlineAttachmentAttrs,
  type InlineAttachmentRuntime,
  isInlineAttachmentType,
} from '@/components/tasks/inline-attachment-extensions.js'
import { restoreLinkText, sanitizeLinkText } from '@/utils/markdown-link-text'

type MentionCategory = 'agent' | 'credential' | 'repo' | 'user'

/**
 * 引用在会话里的类别前缀。写进正文的链接文字和输入区 chip 上的文字共用这张表：
 * 凭证 🔑、代码库 📚，成员 / 智能体保持 @。解析历史内容时按同一批前缀剥掉
 * （见 parseMarkdownToNodes），改这里时两处一起看。
 */
const MENTION_PREFIX: Record<MentionCategory, string> = {
  agent: '@',
  user: '@',
  credential: '🔑',
  repo: '📚',
}

/**
 * 引用的显示文字。sep 是前缀与名称之间的分隔：正文里用普通空格；输入区 chip
 * 用不换行空格——ProseMirror 会把 chip 的 white-space 改回 normal，普通空格会
 * 让 emoji 和名称在窄屏上折成两行，emoji 单独留在上一行。
 */
function mentionLabel(category: string, label: string, sep: string): string {
  const prefix = MENTION_PREFIX[category as MentionCategory] ?? '@'
  return prefix === '@' ? `@${label}` : `${prefix}${sep}${label}`
}

/** 输入区 chip 上的文字（emoji 与名称之间用不换行空格）。 */
function mentionChipText(attrs: Record<string, unknown>): string {
  return mentionLabel(
    String(attrs.category ?? 'agent'),
    String(attrs.label ?? attrs.id ?? ''),
    '\u00A0',
  )
}

/**
 * 扩展 Mention 注册 `category` 属性。
 *
 * 默认 Mention 只声明 id + label，category 在 ProseMirror 的 JSON ↔ Node
 * 转换中会被丢弃。serializeToMarkdown 依赖它区分 mention://agent vs
 * mention://credential，丢失后 fallback 为 'agent'，导致凭证引用变成
 * agent 引用——表现在后端：extractMentionedCredentialIds 永远找不到任何
 * 凭证引用；handleCommentCreate 不调用 materializeCredentials，Agent
 * 上下文里不出现 <credential> 节点，凭证完全不可见。
 */
export const CustomMention = Mention.extend({
  addAttributes() {
    return {
      ...(this.parent?.() as Record<string, unknown>),
      category: {
        default: 'agent',
        parseHTML: (el: HTMLElement) => el.getAttribute('data-category'),
        renderHTML: (attrs: Record<string, unknown>) => ({
          'data-category': attrs.category,
        }),
      },
    }
  },
  addOptions(): MentionOptions {
    const parent = this.parent?.() ?? ({} as MentionOptions)
    return {
      ...parent,
      // chip 上的前缀按类别渲染，不跟 suggestion.char（@）走：三类引用都用 @ 就分不出来。
      renderText: ({ node }) => mentionChipText(node.attrs),
      renderHTML: ({ options, node }) => [
        'span',
        mergeAttributes(options.HTMLAttributes, { 'data-category': node.attrs.category }),
        mentionChipText(node.attrs),
      ],
    }
  },
})

/**
 * MentionEditor stores plain Markdown source text, so unsupported rich-text
 * nodes/marks must not enter the ProseMirror schema and disappear during
 * serialization. Mentions and hard breaks are the only non-text structures it
 * intentionally supports.
 */
export const plainTextStarterKitOptions = {
  blockquote: false,
  bold: false,
  bulletList: false,
  code: false,
  codeBlock: false,
  dropcursor: false,
  gapcursor: false,
  heading: false,
  horizontalRule: false,
  italic: false,
  link: false,
  listItem: false,
  listKeymap: false,
  orderedList: false,
  strike: false,
  trailingNode: false,
  underline: false,
  hardBreak: { keepMarks: false },
} as const

/**
 * Handles Mod-Enter before TipTap's HardBreak extension.
 *
 * Returning true consumes the shortcut. A caller is optional so forms using
 * MentionEditor retain TipTap's default Mod-Enter hard-break behavior.
 */
export function createSubmitShortcutExtension(getOnSubmitShortcut: () => (() => void) | undefined) {
  return Extension.create({
    name: 'submitShortcut',
    priority: 1000,
    addProseMirrorPlugins() {
      return [
        new Plugin({
          props: {
            handleKeyDown: (_view, event) => {
              if (event.key !== 'Enter' || (!event.ctrlKey && !event.metaKey)) return false

              const onSubmitShortcut = getOnSubmitShortcut()
              if (!onSubmitShortcut) return false

              // A task input treats Mod-Enter only as send. During IME composition,
              // consume it without submitting or adding a hard break.
              if (event.isComposing || event.keyCode === 229) return true

              onSubmitShortcut()
              return true
            },
          },
        }),
      ]
    },
  })
}

// --- Types ---

export interface MentionEditorProps {
  /** Initial content (markdown format with mention syntax) */
  content?: string
  /** Called when content changes, receives serialized text */
  onChange?: (value: string) => void
  /** Called when user types @ character */
  onTriggerMention?: () => void
  /** Placeholder text */
  placeholder?: string
  /** Whether the editor is disabled */
  disabled?: boolean
  /** Optional task-specific Mod-Enter action. */
  onSubmitShortcut?: () => void
  /** Additional CSS class for the editor */
  className?: string
  /**
   * Restrict which mention categories can be rendered as mention chips.
   * Categories not in the list are preserved as plain markdown text.
   * When undefined, all categories are allowed (backward-compatible).
   */
  allowedCategories?: ('agent' | 'credential' | 'repo' | 'user')[]
  /**
   * 打开后把 ![名称](mention://attachment/…) / [名称](mention://attachment/…)
   * 渲染成内联图片 / 文件条。默认关闭，表单里的编辑器行为不变。
   */
  inlineAttachments?: InlineAttachmentRuntime
}

export interface MentionEditorRef {
  /** Insert an agent mention chip at the current cursor position */
  insertMention: (agentId: number, label?: string) => void
  /** Insert a credential mention chip at the current cursor position */
  insertCredentialMention: (credentialId: number, label?: string) => void
  /** Insert a repo mention chip at the current cursor position */
  insertRepoMention: (repoId: number, label?: string) => void
  /** Insert a human member mention chip at the current cursor position */
  insertUserMention: (userId: number, label?: string) => void
  /** Set content programmatically */
  setContent: (content: string) => void
  /** Focus the editor；atEnd 把光标落到正文末尾（恢复草稿时用） */
  focus: (options?: { atEnd?: boolean }) => void
  /** Remove the just-typed @ that opened the external agent sheet. */
  consumeMentionTrigger: () => void
  /** 正文里出现的智能体 mention，按出现顺序、去重。 */
  getMentionedAgentIds: () => number[]
  /**
   * 插入若干个附件节点：
   * - 不传 atAnchor / atEnd：在光标处插入，光标落在最后一项之后（focus: false 时不抢焦点）；
   * - 传 atEnd：追加到文档末尾；
   * - 传 atAnchor：按文档坐标插到指定位置，只插节点、不补空格（恢复占位用，不影响其它 anchor）。
   */
  insertAttachmentPlaceholders: (
    items: Array<{
      key: string
      name: string
      type: 'image' | 'file'
      preview?: string | null
      /** 上传中（默认）/ 仅本地预览，等完成标注再上传 / 已就绪 */
      status?: InlineAttachmentAttrs['status']
      src?: string | null
      sourceRef?: string | null
    }>,
    options?: { focus?: boolean; atEnd?: boolean; atAnchor?: number },
  ) => void
  /** 按 key 改节点 attrs（进度 / 就绪 / 失败）；找不到节点就什么都不做 */
  updateAttachment: (key: string, patch: Partial<InlineAttachmentAttrs>) => void
  /** 按 key 删掉节点（详情层的「移除 / 取消上传」用）；找不到就什么都不做 */
  removeAttachment: (key: string) => void
  /** 把指定附件节点替换成原文（长文本粘贴撤销）；找不到节点就什么都不做 */
  replaceAttachmentWithText: (key: string, text: string) => void
  /** 长文本粘贴前：光标前有正文时先另起一段，让附件链接独立成行 */
  ensureLongTextPasteSeparator: () => void
  /** 按 key 取节点当前展示名（详情层兜底：登记表里已经没有这一项时也要能显示 / 移除） */
  getAttachment: (key: string) => { name: string; status: InlineAttachmentAttrs['status'] } | null
  /** 按 canonical 引用找已就绪的图片节点 key；找不到返回 null */
  findAttachmentKeyBySrc: (src: string) => string | null
  /**
   * 把一条已完成的大文件引用追加到文档末尾（最后一段末尾）。
   * 不改变当前 selection、不抢焦点；插入后 onUpdate 会回调 onChange。
   */
  appendWorkfileRef: (ref: string, name: string) => void
  /**
   * 把一段纯文本追加到文档末尾（新起一段）。
   * 只做插入，不整段重设文档——上传中的附件节点不在 Markdown 里，重设会把它们清掉。
   */
  appendText: (text: string) => void
}

// --- Mention serialization ---

export interface TipTapNode {
  type?: string
  text?: string
  content?: TipTapNode[]
  attrs?: Record<string, unknown>
}

export interface TipTapJSON {
  content?: TipTapNode[]
}

/** Serialize TipTap JSON to markdown with mention syntax */
export function serializeToMarkdown(json: TipTapJSON): string {
  const parts: string[] = []
  let isFirstParagraph = true
  // 内联附件单独占一段：评论渲染里图片是按块排的，夹在句子中间会被文字挤到两侧。
  // 输入区里它仍然是跟着文字走的一行，只是写进正文时前后加空行。
  let pendingBreak = false

  function pushText(text: string) {
    if (!text) return
    let value = text
    if (pendingBreak) {
      pendingBreak = false
      if (!value.startsWith('\n')) {
        parts.push('\n\n')
        // 断行后紧跟的空格是排版残留，去掉
        value = value.replace(/^[ \t]+/, '')
      }
    }
    parts.push(value)
  }

  function pushBlankLine() {
    const last = parts.at(-1)
    if (typeof last === 'string') parts[parts.length - 1] = last.replace(/[ \t]+$/, '')
    const tail = parts.join('')
    if (tail && !tail.endsWith('\n\n')) parts.push(tail.endsWith('\n') ? '\n' : '\n\n')
  }

  function walk(nodes: TipTapNode[]) {
    for (const node of nodes) {
      if (node.type === 'mention') {
        const category = String(node.attrs?.category || 'agent')
        const url = `mention://${category}/${String(node.attrs?.id ?? '')}`
        const label = String(node.attrs?.label || node.attrs?.id || '')
        if (category in MENTION_PREFIX) {
          parts.push(`[${mentionLabel(category, label, ' ')}](${url})`)
        }
      } else if (isInlineAttachmentType(node.type)) {
        // 上传中 / 失败不写进 Markdown：正文只表达已就绪的内容
        if (node.attrs?.status === 'ready' && node.attrs?.src) {
          const name = sanitizeLinkText(String(node.attrs.name ?? ''))
          const image = node.type === INLINE_ATTACHMENT_IMAGE
          if (image) {
            // 图片是块级内容：单独占一段，评论里文字不会被 200px 的图挤到两侧
            pushBlankLine()
            parts.push(`![${name}](${node.attrs.src})`)
            pendingBreak = true
          } else {
            // 文件是句中链接（「规范见附件 [规范.pdf] 你看下」），保持内联
            parts.push(`[${name}](${node.attrs.src})`)
          }
        }
      } else if (node.type === 'hardBreak') {
        pendingBreak = false
        parts.push('\n')
      } else if (node.type === 'text') {
        pushText(node.text || '')
      } else if (node.type === 'paragraph') {
        if (!isFirstParagraph) parts.push('\n\n')
        isFirstParagraph = false
        if (node.content) walk(node.content)
      } else if (node.content) {
        walk(node.content)
      }
    }
  }

  walk(json.content || [])
  return parts.join('')
}

/** Parse markdown with mention syntax to TipTap JSON */
export function parseMarkdownToNodes(
  text: string,
  allowedCategories?: ('agent' | 'credential' | 'repo' | 'user')[],
  options?: { inlineAttachments?: boolean },
): TipTapNode[] {
  const nodes: TipTapNode[] = []
  // 一个正则扫完：图片（! 前缀）/ 链接 / mention。attachment 是附件引用，
  // 其它四类是 mention；前缀不同，不会互相误判。
  const tokenRegex =
    /(!?)\[([^\]]+)\]\(mention:\/\/(agent|credential|repo|user|attachment|workfile)\/([^)]+)\)/g
  let lastIndex = 0
  let match: RegExpExecArray | null = tokenRegex.exec(text)

  while (match !== null) {
    // Add text before the token
    if (match.index > lastIndex) {
      const textContent = text.slice(lastIndex, match.index)
      if (textContent) {
        nodes.push({ type: 'text', text: textContent })
      }
    }

    const bang = match[1] === '!'
    const rawLabel = match[2]
    const category = match[3] // 'agent' | 'credential' | 'repo' | 'user' | 'attachment' | 'workfile'
    const id = match[4]

    if (category === 'attachment') {
      if (!options?.inlineAttachments) {
        // 没开启内联附件：整段保持纯文本，行为和以前一致
        nodes.push({ type: 'text', text: match[0] })
      } else {
        nodes.push({
          type: bang ? INLINE_ATTACHMENT_IMAGE : INLINE_ATTACHMENT_FILE,
          attrs: {
            // 稳定 key：草稿恢复的图没有本地 File，但标注/替换要靠 key 定位节点；用 attachment id 生成，重开也不变
            key: `draft-${id}`,
            name: restoreLinkText(rawLabel),
            src: `mention://attachment/${id}`,
            status: 'ready',
            preview: null,
          },
        })
      }
    } else if (category === 'workfile') {
      if (!options?.inlineAttachments) {
        // 表单里的编辑器没有内联文件节点：保持纯文本，和 attachment 同一条规则
        nodes.push({ type: 'text', text: match[0] })
      } else {
        const parts = workfileRefParts(`mention://workfile/${id}`)
        nodes.push({
          type: bang ? INLINE_ATTACHMENT_IMAGE : INLINE_ATTACHMENT_FILE,
          attrs: {
            // 稳定 key：草稿重开、上传完成插入用同一套定位方式
            key: parts ? `workfile-${parts.computerId}-${parts.id}` : `workfile-draft-${id}`,
            name: restoreLinkText(rawLabel),
            src: `mention://workfile/${id}`,
            status: 'ready',
            preview: null,
          },
        })
      }
    } else if (
      allowedCategories &&
      !allowedCategories.includes(category as 'agent' | 'credential' | 'repo' | 'user')
    ) {
      // Not an allowed category — preserve as plain markdown text
      nodes.push({ type: 'text', text: match[0] })
    } else {
      // Allowed — create mention node
      // Strip leading prefix (@ / 🔑 / 📚) — not part of the label.
      // Also normalizes historical corrupted content (e.g. @@agent).
      const label = rawLabel.replace(/^(?:@+|🔑\s*|📚\s*)/, '')
      nodes.push({
        type: 'mention',
        attrs: { id, label, category },
      })
    }

    lastIndex = match.index + match[0].length
    match = tokenRegex.exec(text)
  }

  // Add remaining text
  if (lastIndex < text.length) {
    const remaining = text.slice(lastIndex)
    if (remaining) {
      nodes.push({ type: 'text', text: remaining })
    }
  }

  return options?.inlineAttachments ? collapseAttachmentBreaks(nodes) : nodes
}

/** 从 workfile ref 里取出 computerId / id，生成稳定的节点 key。 */
function workfileRefParts(ref: string): { computerId: string; id: string } | null {
  const match = /^mention:\/\/workfile\/([1-9]\d*)\/([1-9]\d*)\.[a-z0-9]{1,10}$/.exec(ref)
  if (!match?.[1] || !match[2]) return null
  return { computerId: match[1], id: match[2] }
}

/**
 * 内联附件写进正文时前后带空行（评论里按块渲染），但输入区要保持「跟着文字走」：
 * 解析草稿时把紧贴附件的空行收掉，输入区就还是一行。
 * 只收空行，不动用户真在附件前面写的文字。
 */
function collapseAttachmentBreaks(nodes: TipTapNode[]): TipTapNode[] {
  const result: TipTapNode[] = []
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i]
    if (!node) continue
    const isAttachment = isInlineAttachmentType(node.type)
    if (isAttachment) {
      const prev = result.at(-1)
      if (prev?.type === 'text' && typeof prev.text === 'string') {
        const trimmed = prev.text.replace(/\n+$/, '')
        if (trimmed) prev.text = trimmed
        else result.pop()
      }
    } else if (node.type === 'text' && typeof node.text === 'string') {
      const prevIsAttachment = isInlineAttachmentType(result.at(-1)?.type)
      node.text = prevIsAttachment ? node.text.replace(/^\n+/, '') : node.text
      if (!node.text) continue
    }
    result.push(node)
  }
  return result
}

/**
 * 按文档坐标找插入位置。
 *
 * 坐标 = 占位之前的内容长度：每个文字字符算 1，每个内联节点（mention / 附件 / 硬换行）
 * 也算 1，块边界不算。和节点扩展里对账插件用的是同一套数法，恢复时才对得上。
 * 刚好落在文字中间时按字符切开；超出正文长度时贴到最后一段末尾（正文被删短了）。
 */
function findPosAtAnchor(doc: PMNode, anchor: number): number {
  let count = 0
  let found: number | null = null
  doc.descendants((node, pos) => {
    if (found !== null) return false
    if (node.isText) {
      if (count + node.nodeSize > anchor) {
        found = pos + (anchor - count)
        return false
      }
      count += node.nodeSize
      return false
    }
    if (node.isInline) {
      if (count >= anchor) {
        found = pos
        return false
      }
      count += 1
      return false
    }
    return true
  })
  if (found !== null) return found
  const last = doc.lastChild
  return last?.isTextblock ? doc.content.size - 1 : doc.content.size
}

// --- Component Helper ---

function insertMentionNode(
  editor: Editor | null,
  id: string,
  category: 'agent' | 'credential' | 'repo' | 'user',
  label?: string,
) {
  if (!editor) return
  // Delete the @ character that triggered the mention (if present)
  const { from } = editor.state.selection
  if (from > 0) {
    const charBefore = editor.state.doc.textBetween(from - 1, from)
    if (charBefore === '@') {
      editor
        .chain()
        .deleteRange({ from: from - 1, to: from })
        .run()
    }
  }
  // Add a space before the mention if needed
  const { $from } = editor.state.selection
  const textBefore = $from.parent.textContent.slice(0, $from.parentOffset)
  if (textBefore && !/\s$/.test(textBefore)) {
    editor.chain().insertContent(' ').run()
  }
  // Insert mention chip (+ trailing space only if next char is not whitespace)
  const { $from: $fromAfter } = editor.state.selection
  const textAfter = $fromAfter.parent.textContent.slice($fromAfter.parentOffset)
  const addTrailingSpace = !textAfter || !/^\s/.test(textAfter)
  // 不 focus：插入提及不需要抢焦点，键盘开合由「打开面板时是否有焦点」决定。
  // 编辑器选区在面板打开前就存在，insertContent 不依赖 DOM 焦点。
  editor
    .chain()
    .insertContent([
      {
        type: 'mention',
        attrs: {
          id,
          label: label || id,
          category,
        },
      },
      ...(addTrailingSpace ? [{ type: 'text' as const, text: ' ' }] : []),
    ])
    .run()
}

// --- Main Component ---

export const MentionEditor = forwardRef<MentionEditorRef, MentionEditorProps>(
  (
    {
      content = '',
      onChange,
      onTriggerMention,
      placeholder = '输入评论...',
      disabled = false,
      onSubmitShortcut,
      className,
      allowedCategories,
      inlineAttachments,
    },
    ref,
  ) => {
    // 布尔化：调用方每次渲染都会新建 runtime 对象，直接进依赖会让 effect 每帧重跑
    const inlineEnabled = Boolean(inlineAttachments)
    const [isFocused, setIsFocused] = useState(false)
    const containerRef = useRef<HTMLDivElement>(null)
    const lastContentRef = useRef(content)
    const submitShortcutRef = useRef(onSubmitShortcut)
    submitShortcutRef.current = onSubmitShortcut
    // 占位文案可能随调用方变化，用 ref 让 TipTap Placeholder 读取最新值。
    const placeholderRef = useRef(placeholder)
    placeholderRef.current = placeholder

    const editor = useEditor({
      extensions: [
        StarterKit.configure(plainTextStarterKitOptions),
        Placeholder.configure({
          placeholder: () => placeholderRef.current,
        }),
        CustomMention.configure({
          HTMLAttributes: {
            class: 'mention-chip',
          },
          // Delete mention + @ together on Backspace (default leaves @ behind)
          deleteTriggerWithBackspace: true,
          // No suggestion — we use external PickerModal
          suggestion: {
            char: '@',
            // Disable the built-in suggestion menu
            allowSpaces: true,
            items: () => [],
            render: () => ({
              onStart: () => {
                /* noop */
              },
              onUpdate: () => {
                /* noop */
              },
              onKeyDown: () => false,
              onExit: () => {
                /* noop */
              },
            }),
            command: () => {
              /* noop */
            },
          },
        }),
        createSubmitShortcutExtension(() => submitShortcutRef.current),
        ...(inlineAttachments ? createInlineAttachmentExtensions(inlineAttachments) : []),
      ],
      content: content
        ? {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: parseMarkdownToNodes(content, allowedCategories, {
                  inlineAttachments: inlineEnabled,
                }),
              },
            ],
          }
        : '<p></p>',
      editorProps: {
        attributes: {
          class: 'mention-editor-content',
          'data-placeholder': placeholder,
        },
      },
      editable: !disabled,
      onUpdate: ({ editor, transaction }) => {
        const markdown = serializeToMarkdown(editor.getJSON())
        // 上传进度只改节点 attrs、不改 Markdown：没变就不回调，避免每 1% 写一次草稿和 localStorage
        if (markdown === lastContentRef.current) return
        onChange?.(markdown)

        // Detect if user just typed @ character
        let shouldTriggerMention = false
        if (onTriggerMention) {
          const { selection } = transaction
          const { $from } = selection
          const textBefore = $from.parent.textContent.slice(0, $from.parentOffset)
          // Check if the last character is @
          shouldTriggerMention = textBefore.endsWith('@') && !lastContentRef.current.endsWith('@')
        }

        // Update before invoking the callback because it may synchronously delete the trigger
        // and cause a nested editor update. The nested update must win for the next @ detection.
        lastContentRef.current = markdown
        if (shouldTriggerMention) onTriggerMention?.()
      },
      onFocus: () => setIsFocused(true),
      onBlur: () => setIsFocused(false),
    })

    // Sync editable state when disabled prop changes
    useEffect(() => {
      if (editor) {
        editor.setEditable(!disabled)
      }
    }, [editor, disabled])

    // Expose editor methods
    useImperativeHandle(ref, () => ({
      getMentionedAgentIds: () => {
        const ids: number[] = []
        const walk = (nodes: TipTapNode[] | undefined) => {
          for (const node of nodes ?? []) {
            if (node.type === 'mention' && String(node.attrs?.category ?? 'agent') === 'agent') {
              const id = Number(node.attrs?.id)
              if (Number.isFinite(id) && !ids.includes(id)) ids.push(id)
            }
            walk(node.content)
          }
        }
        walk(editor.getJSON().content as TipTapNode[] | undefined)
        return ids
      },
      insertMention: (agentId: number, label?: string) => {
        insertMentionNode(editor, String(agentId), 'agent', label || `已删除智能体`)
      },
      insertCredentialMention: (credentialId: number, label?: string) => {
        insertMentionNode(editor, String(credentialId), 'credential', label || '未知凭证')
      },
      insertRepoMention: (repoId: number, label?: string) => {
        insertMentionNode(editor, String(repoId), 'repo', label || '未知代码库')
      },
      insertUserMention: (userId: number, label?: string) => {
        insertMentionNode(editor, String(userId), 'user', label || '未知用户')
      },
      setContent: (newContent: string) => {
        if (editor) {
          const json = {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: parseMarkdownToNodes(newContent, allowedCategories, {
                  inlineAttachments: inlineEnabled,
                }),
              },
            ],
          }
          editor.commands.setContent(json)
        }
      },
      focus: (options) => {
        if (options?.atEnd) {
          editor?.commands.focus('end')
          return
        }
        editor?.commands.focus()
      },
      consumeMentionTrigger: () => {
        if (!editor) return
        const { from } = editor.state.selection
        if (from > 0 && editor.state.doc.textBetween(from - 1, from) === '@') {
          editor
            .chain()
            .deleteRange({ from: from - 1, to: from })
            .focus()
            .run()
        }
      },
      insertAttachmentPlaceholders: (items, options) => {
        if (!editor || !inlineAttachments || items.length === 0) return
        const toAttrs = (item: (typeof items)[number]) => ({
          key: item.key,
          name: item.name,
          src: item.src ?? null,
          status: item.status ?? 'uploading',
          preview: item.preview ?? null,
          sourceRef: item.sourceRef ?? null,
        })

        // 恢复占位：按坐标插，只插节点不补空格——补空格会移动后面节点的坐标
        if (options?.atAnchor !== undefined) {
          const pos = findPosAtAnchor(editor.state.doc, options.atAnchor)
          const nodes = items.map((item) =>
            editor.schema.nodes[
              item.type === 'image' ? INLINE_ATTACHMENT_IMAGE : INLINE_ATTACHMENT_FILE
            ].create(toAttrs(item)),
          )
          const tr = editor.state.tr.insert(pos, nodes)
          tr.setMeta('addToHistory', false)
          editor.view.dispatch(tr)
          return
        }

        const { doc } = editor.state
        const last = doc.lastChild
        const atEnd = options?.atEnd === true
        const insertPos = last?.isTextblock ? doc.content.size - 1 : doc.content.size
        const textBefore = atEnd
          ? last?.isTextblock
            ? last.textContent
            : ''
          : editor.state.selection.$from.parent.textContent.slice(
              0,
              editor.state.selection.$from.parentOffset,
            )
        const nodes: Array<Record<string, unknown>> = []
        if (textBefore && !/\s$/.test(textBefore)) nodes.push({ type: 'text', text: ' ' })
        for (const item of items) {
          nodes.push({
            type: item.type === 'image' ? INLINE_ATTACHMENT_IMAGE : INLINE_ATTACHMENT_FILE,
            attrs: toAttrs(item),
          })
          // 每项后面留一个空格，接着打字不会贴在一起
          nodes.push({ type: 'text', text: ' ' })
        }
        const chain = editor.chain()
        const withFocus = options?.focus === false ? chain : chain.focus()
        if (atEnd) withFocus.insertContentAt(insertPos, nodes, { updateSelection: false }).run()
        else withFocus.insertContent(nodes).run()
      },
      getAttachment: (key) => {
        if (!editor) return null
        let found: { name: string; status: InlineAttachmentAttrs['status'] } | null = null
        editor.state.doc.descendants((node) => {
          if (found) return false
          if (!isInlineAttachmentType(node.type.name)) return
          if (node.attrs.key !== key) return
          found = {
            name: String(node.attrs.name ?? ''),
            status: node.attrs.status as InlineAttachmentAttrs['status'],
          }
          return false
        })
        return found
      },
      removeAttachment: (key) => {
        if (!editor) return
        let target: { pos: number; size: number } | null = null
        editor.state.doc.descendants((node, pos) => {
          if (target) return false
          if (!isInlineAttachmentType(node.type.name)) return
          if (node.attrs.key !== key) return
          target = { pos, size: node.nodeSize }
          return false
        })
        if (!target) return
        const { pos, size } = target as { pos: number; size: number }
        const tr = editor.state.tr.delete(pos, pos + size)
        // 删节点不进撤销栈：详情层移除是明确动作，撤销不该把失败节点翻回来
        tr.setMeta('addToHistory', false)
        editor.view.dispatch(tr)
      },
      ensureLongTextPasteSeparator: () => {
        if (!editor) return
        const { $from } = editor.state.selection
        const textBefore = $from.parent.textContent.slice(0, $from.parentOffset)
        if (!textBefore.trim()) return
        // 另起一段，附件链接从新段落开始；任务标题才能稳定取第一行
        editor.chain().splitBlock().run()
      },
      replaceAttachmentWithText: (key, text) => {
        if (!editor || !text) return
        let target: { pos: number; size: number } | null = null
        editor.state.doc.descendants((node, pos) => {
          if (target) return false
          if (!isInlineAttachmentType(node.type.name)) return
          if (node.attrs.key !== key) return
          target = { pos, size: node.nodeSize }
          return false
        })
        if (!target) return
        const { pos, size } = target as { pos: number; size: number }
        // 先删节点再插文本：删节点不进撤销栈，避免撤销恢复一个已中止上传的死节点
        const tr = editor.state.tr.delete(pos, pos + size)
        tr.setMeta('addToHistory', false)
        editor.view.dispatch(tr)
        const nodes: Array<Record<string, unknown>> = []
        for (const [index, line] of text.replace(/\r\n?/g, '\n').split('\n').entries()) {
          if (index > 0) nodes.push({ type: 'hardBreak' })
          if (line) nodes.push({ type: 'text', text: line })
        }
        if (nodes.length === 0) return
        editor.chain().focus().insertContentAt(pos, nodes).run()
      },
      appendText: (text) => {
        if (!editor || !text) return
        const { doc } = editor.state
        const content: Array<Record<string, unknown>> = []
        // 末尾已有内容时另起一段，避免和上一句粘在一起。
        if (doc.textContent.trim().length > 0) content.push({ type: 'paragraph' })
        for (const line of text.split('\n')) {
          content.push(
            line
              ? { type: 'paragraph', content: [{ type: 'text', text: line }] }
              : { type: 'paragraph' },
          )
        }
        editor.chain().insertContentAt(doc.content.size, content).run()
      },
      appendWorkfileRef: (ref, name) => {
        if (!editor) return
        const fileType = editor.schema.nodes[INLINE_ATTACHMENT_FILE]
        const parts = workfileRefParts(ref)
        const linkNode = fileType
          ? fileType.create({
              key: parts ? `workfile-${parts.computerId}-${parts.id}` : `workfile-${ref}`,
              name,
              src: ref,
              status: 'ready',
              preview: null,
            })
          : editor.schema.text(`[${sanitizeLinkText(name)}](${ref})`)
        const { doc } = editor.state
        const last = doc.lastChild
        const insertPos = last?.isTextblock ? doc.content.size - 1 : doc.content.size
        const tr = editor.state.tr
        // 末尾紧贴文字时补一个空格，链接不会粘在前一句话最后一个字上。
        const textBefore = last?.isTextblock ? last.textContent : ''
        if (textBefore && !/\s$/.test(textBefore)) {
          tr.insert(insertPos, editor.schema.text(' '))
          tr.insert(insertPos + 1, linkNode)
        } else {
          tr.insert(insertPos, linkNode)
        }
        editor.view.dispatch(tr)
      },
      updateAttachment: (key, patch) => {
        if (!editor) return
        let target: { pos: number; attrs: Record<string, unknown> } | null = null
        editor.state.doc.descendants((node, pos) => {
          if (!isInlineAttachmentType(node.type.name)) return
          if (node.attrs.key !== key) return
          target = { pos, attrs: node.attrs as Record<string, unknown> }
          return false
        })
        if (!target) return
        const { pos, attrs } = target as { pos: number; attrs: Record<string, unknown> }
        const tr = editor.state.tr.setNodeMarkup(pos, undefined, { ...attrs, ...patch })
        // 状态更新不进撤销栈：撤销不该把已传完的图翻回「上传中」
        tr.setMeta('addToHistory', false)
        editor.view.dispatch(tr)
      },
      findAttachmentKeyBySrc: (src) => {
        if (!editor) return null
        let key: string | null = null
        editor.state.doc.descendants((node) => {
          // 只复用图片节点；文件条即使引用相同，也不能把标注结果写回文件节点
          if (node.type.name !== INLINE_ATTACHMENT_IMAGE) return
          if (node.attrs.status !== 'ready') return
          if (node.attrs.src !== src && node.attrs.sourceRef !== src) return
          key = (node.attrs.key as string | null) ?? null
          return false
        })
        return key
      },
    }))

    // Sync external content changes
    useEffect(() => {
      if (editor && content !== undefined) {
        const currentMarkdown = serializeToMarkdown(editor.getJSON())
        if (currentMarkdown !== content) {
          const json = {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: parseMarkdownToNodes(content, allowedCategories, {
                  inlineAttachments: inlineEnabled,
                }),
              },
            ],
          }
          editor.commands.setContent(json)
        }
      }
    }, [content, editor, allowedCategories, inlineEnabled])

    return (
      <div
        ref={containerRef}
        className={`mention-editor-wrapper ${isFocused ? 'focused' : ''} ${className || ''}`}
      >
        <EditorContent editor={editor} />
      </div>
    )
  },
)
MentionEditor.displayName = 'MentionEditor'
