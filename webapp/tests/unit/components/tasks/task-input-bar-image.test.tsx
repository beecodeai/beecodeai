/**
 * TaskInputBar 粘贴/拖拽上传图片 单元测试
 *
 * 测试策略：
 * - 通过 fireEvent 模拟事件，验证 handler 逻辑
 * - 拖拽 overlay 的视觉状态通过 DOM 查询验证
 * - 文件类型过滤通过构造不同 mock 数据测试
 */
import { act, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { TaskInputBar } from '@/components/tasks/task-input-bar.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

// ── Mock MentionEditor ──
vi.mock('@/components/mention-editor.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  const MockMentionEditor = React.forwardRef<any, any>(function MockMentionEditor(
    { content, onChange, placeholder, disabled }: Record<string, unknown>,
    ref: any,
  ) {
    React.useImperativeHandle(ref, () => ({
      insertMention: () => {},
      setContent: () => {},
      focus: () => {},
    }))
    return React.createElement(
      'div',
      { 'data-testid': 'mention-editor-mock' },
      React.createElement('textarea', {
        'data-testid': 'mock-editor-textarea',
        defaultValue: content,
        placeholder,
        disabled,
        onChange: (e: any) => (onChange as (v: string) => void)?.(e.target.value),
      }),
    )
  })
  // Keep serializeToMarkdown for chain
  return {
    MentionEditor: MockMentionEditor,
    serializeToMarkdown: (json: any) => {
      const p: string[] = []
      const w = (n: any[]) => {
        for (const x of n) {
          if (x.type === 'mention') p.push(`[@${x.attrs?.label}](mention://agent/${x.attrs?.id})`)
          else if (x.type === 'text') p.push(x.text || '')
          else if (x.content) w(x.content)
        }
      }
      w(json.content || [])
      return p.join('')
    },
  }
})

// ── Mock SDK client ──
const mockUpload = vi.fn()
const mockDataSourceList = vi.fn().mockResolvedValue([])
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    upload: { upload: mockUpload },
    dataSource: { list: mockDataSourceList },
  }),
}))
vi.mock('@/services/stage-store.js', () => ({
  useStageStore: () => ({ stages: [], fetchStages: vi.fn() }),
}))

// ── Constants ──
const PROPS = {
  taskId: 't1',
  onSend: vi.fn(),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
  sending: false,
  isClosed: false,
}
const CARD = '[data-testid="task-message-editor-container"]'
const fn = (name: string, type: string) => new File(['x'], name, { type })

/** 构造 clipboardData.items — 直接用数组，Array.from 原生支持 */
function cbItems(entries: Array<{ type: string; file?: File }>) {
  return entries.map((e) => ({
    kind: 'file' as const,
    type: e.type,
    getAsFile: () => e.file ?? null,
  }))
}

/** 构造 mock dataTransfer */
function dt(files: File[], types: string[] = ['Files']) {
  return { types, files }
}

/** 在元素上派发携带 clipboardData 的原生 paste 事件 */
function paste(el: Element, data: ReturnType<typeof cbItems>) {
  const e = new Event('paste', { bubbles: true, cancelable: true })
  Object.defineProperty(e, 'clipboardData', { value: { items: data }, configurable: true })
  return el.dispatchEvent(e)
}

/** 在元素上派发携带 dataTransfer 的原生 drag 事件 */
function drag(el: Element, type: string, t: ReturnType<typeof dt>) {
  const me = new MouseEvent(type, { bubbles: true, cancelable: true })
  Object.defineProperty(me, 'dataTransfer', { value: t, configurable: true })
  return el.dispatchEvent(me)
}

describe('TaskInputBar — 粘贴/拖拽上传', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
    mockUpload.mockResolvedValue({ path: '20260702/u.png' })
  })

  // ═══ 粘贴 ═══

  it('粘贴图片 → upload 并更新草稿', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('ss.png', 'image/png')
    const card = document.querySelector(CARD)!

    await act(async () => {
      paste(card, cbItems([{ type: 'image/png', file: f }]))
    })

    expect(mockUpload).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      const d = useTaskDraftStore.getState().drafts.t1
      expect(d?.attachments).toHaveLength(1)
      expect(d?.attachments[0]?.path).toBe('20260702/u.png')
    })
  })

  it('粘贴纯文本 → 不调用 upload', () => {
    render(<TaskInputBar {...PROPS} />)
    const card = document.querySelector(CARD)!
    paste(card, cbItems([{ type: 'text/plain' }]))
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('sending=true → 粘贴跳过', () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('ss.png', 'image/png')
    paste(document.querySelector(CARD)!, cbItems([{ type: 'image/png', file: f }]))
    expect(mockUpload).not.toHaveBeenCalled()
  })

  // ═══ 拖拽 ═══

  it('dragEnter 含 Files → 显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    expect(card.querySelector('.text-primary')).toBeTruthy()
  })

  it('dragEnter 不含 Files → 不显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'dragenter', dt([f], ['text/html']))
    })
    expect(card.querySelector('.text-primary')).toBeNull()
  })

  it('dragEnter/Leave 嵌套计数器正确', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    expect(card.querySelector('.text-primary')).toBeTruthy()

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    await act(async () => {
      drag(card, 'dragleave', dt([f]))
    })
    // 遮罩仍显示 (counter=1)
    expect(card.querySelector('.text-primary')).toBeTruthy()

    await act(async () => {
      drag(card, 'dragleave', dt([f]))
    })
    // 遮罩消失 (counter=0)
    expect(card.querySelector('.text-primary')).toBeNull()
  })

  it('drop 图片文件 → upload 并更新草稿', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    // 先 dragEnter 设置状态
    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    await act(async () => {
      drag(card, 'drop', dt([f]))
    })

    expect(mockUpload).toHaveBeenCalledTimes(1)
    await waitFor(() => {
      expect(useTaskDraftStore.getState().drafts.t1?.attachments).toHaveLength(1)
    })
    expect(card.querySelector('.text-primary')).toBeNull()
  })

  it('drop 非图片文件 → 也触发 upload', async () => {
    render(<TaskInputBar {...PROPS} />)
    const pdf = fn('doc.pdf', 'application/pdf')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'drop', dt([pdf]))
    })
    expect(mockUpload).toHaveBeenCalledTimes(1)
  })

  it('sending=true → drop 跳过', async () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'drop', dt([f]))
    })
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('sending=true → dragEnter 不显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(CARD)!

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    expect(card.querySelector('.text-primary')).toBeNull()
  })
})
