/**
 * MentionEditor — TipTap-based rich text editor with @mention support
 *
 * Features:
 * - @ mention trigger via external PickerModal (not inline dropdown)
 * - Inline mention chips (blue badges)
 * - Markdown serialization for backward compatibility
 * - Integration with existing draft store
 */

import { Extension } from '@tiptap/core'
import Mention from '@tiptap/extension-mention'
import { Placeholder } from '@tiptap/extensions'
import { Plugin } from '@tiptap/pm/state'
import { type Editor, EditorContent, useEditor } from '@tiptap/react'
import StarterKit from '@tiptap/starter-kit'
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'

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
  /** Focus the editor */
  focus: () => void
  /** Remove the just-typed @ that opened the external agent sheet. */
  consumeMentionTrigger: () => void
}

// --- Mention serialization ---

export interface TipTapNode {
  type?: string
  text?: string
  content?: TipTapNode[]
  attrs?: Record<string, string>
}

export interface TipTapJSON {
  content?: TipTapNode[]
}

/** Serialize TipTap JSON to markdown with mention syntax */
export function serializeToMarkdown(json: TipTapJSON): string {
  const parts: string[] = []
  let isFirstParagraph = true

  function walk(nodes: TipTapNode[]) {
    for (const node of nodes) {
      if (node.type === 'mention') {
        const category = node.attrs?.category || 'agent'
        const url = `mention://${category}/${node.attrs?.id}`
        const label = node.attrs?.label || node.attrs?.id || ''
        if (category === 'agent' || category === 'user') {
          parts.push(`[@${label}](${url})`)
        } else if (category === 'credential') {
          parts.push(`[🔑 ${label}](${url})`)
        } else if (category === 'repo') {
          parts.push(`[📚 ${label}](${url})`)
        }
      } else if (node.type === 'hardBreak') {
        parts.push('\n')
      } else if (node.type === 'text') {
        parts.push(node.text || '')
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
): TipTapNode[] {
  const nodes: TipTapNode[] = []
  const mentionRegex = /\[([^\]]+)\]\(mention:\/\/(agent|credential|repo|user)\/([^)]+)\)/g
  let lastIndex = 0
  let match: RegExpExecArray | null = mentionRegex.exec(text)

  while (match !== null) {
    // Add text before mention
    if (match.index > lastIndex) {
      const textContent = text.slice(lastIndex, match.index)
      if (textContent) {
        nodes.push({ type: 'text', text: textContent })
      }
    }

    const category = match[2] // 'agent', 'credential', 'repo', or 'user'

    if (
      allowedCategories &&
      !allowedCategories.includes(category as 'agent' | 'credential' | 'repo' | 'user')
    ) {
      // Not an allowed category — preserve as plain markdown text
      nodes.push({ type: 'text', text: match[0] })
    } else {
      // Allowed — create mention node
      // Strip leading prefix (@ / 🔑 / 📚) — not part of the label.
      // Also normalizes historical corrupted content (e.g. @@agent).
      const label = match[1].replace(/^(?:@+|🔑\s*|📚\s*)/, '')
      const id = match[3] // e.g. "agent-1"
      nodes.push({
        type: 'mention',
        attrs: { id, label, category },
      })
    }

    lastIndex = match.index + match[0].length
    match = mentionRegex.exec(text)
  }

  // Add remaining text
  if (lastIndex < text.length) {
    const remaining = text.slice(lastIndex)
    if (remaining) {
      nodes.push({ type: 'text', text: remaining })
    }
  }

  return nodes.length > 0 ? nodes : [{ type: 'text', text: '' }]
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
  editor
    .chain()
    .focus()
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
    },
    ref,
  ) => {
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
      ],
      content: content
        ? {
            type: 'doc',
            content: [
              { type: 'paragraph', content: parseMarkdownToNodes(content, allowedCategories) },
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
      insertMention: (agentId: number, label?: string) => {
        insertMentionNode(editor, String(agentId), 'agent', label || `已删除 Agent`)
      },
      insertCredentialMention: (credentialId: number, label?: string) => {
        insertMentionNode(editor, String(credentialId), 'credential', label || '未知 Credential')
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
                content: parseMarkdownToNodes(newContent, allowedCategories),
              },
            ],
          }
          editor.commands.setContent(json)
        }
      },
      focus: () => editor?.commands.focus(),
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
                content: parseMarkdownToNodes(content, allowedCategories),
              },
            ],
          }
          editor.commands.setContent(json)
        }
      }
    }, [content, editor, allowedCategories])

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
