/**
 * TaskInputBar 粘贴/拖拽上传 + 回归测试
 *
 * 测试策略：
 * - 通过 fireEvent 模拟事件，验证 handler 逻辑
 * - 拖拽 overlay 的视觉状态通过 DOM 查询验证
 * - 文件类型过滤通过构造不同 mock 数据测试
 * - onTriggerMention / onUploadingChange 回调传递验证
 */
import { act, createEvent, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createRef } from 'react'
import { toast } from 'sonner'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetInlineUploadsForTest } from '@/components/tasks/inline-attachment-upload-store.js'
import { TaskInputBar, type TaskInputBarHandle } from '@/components/tasks/task-input-bar.js'
import { useAgentStore } from '@/services/agent-store.js'
import { useComputerStore } from '@/services/computer-store.js'
import { useRepoStore } from '@/services/repo-store.js'
import { useTaskDraftStore } from '@/services/task-draft-store.js'

// ── Mock toast (must use vi.fn() directly inside factory due to hoisting) ──
vi.mock('sonner', () => ({ toast: { error: vi.fn() } }))

// ── Mock ImageAnnotation：只验证「预览图完成 → 上传并插入输入框」这条链路 ──
vi.mock('@/components/tasks/image-annotation.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  const MockImageAnnotation = React.forwardRef(
    (props: { onStrokeCountChange: (n: number) => void }, ref: any) => {
      React.useImperativeHandle(ref, () => ({
        undo: () => 1,
        toBlob: async () => new Blob(['annotated'], { type: 'image/jpeg' }),
      }))
      React.useEffect(() => {
        props.onStrokeCountChange(1)
      }, [props.onStrokeCountChange])
      return React.createElement('div', { 'data-testid': 'image-annotation-mock' })
    },
  )
  return { ImageAnnotation: MockImageAnnotation }
})

// ── Mock MentionEditor ──
const editorMethods = vi.hoisted(() => ({
  insertMention: vi.fn(),
  focus: vi.fn(),
  consumeMentionTrigger: vi.fn(),
  insertAttachmentPlaceholders: vi.fn(),
  updateAttachment: vi.fn(),
  findAttachmentKeyBySrc: vi.fn(() => null),
  removeAttachment: vi.fn(),
}))

vi.mock('@/components/mention-editor.js', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const React = require('react')
  const MockMentionEditor = React.forwardRef<any, any>(function MockMentionEditor(
    {
      content,
      onChange,
      onSubmitShortcut,
      onTriggerMention,
      placeholder,
      disabled,
    }: Record<string, unknown>,
    ref: any,
  ) {
    const latestContent = React.useRef(content)
    latestContent.current = content
    React.useImperativeHandle(ref, () => ({
      insertMention: editorMethods.insertMention,
      insertCredentialMention: () => {},
      insertRepoMention: () => {},
      setContent: () => {},
      focus: editorMethods.focus,
      consumeMentionTrigger: editorMethods.consumeMentionTrigger,
      insertAttachmentPlaceholders: editorMethods.insertAttachmentPlaceholders,
      updateAttachment: editorMethods.updateAttachment,
      findAttachmentKeyBySrc: editorMethods.findAttachmentKeyBySrc,
      removeAttachment: editorMethods.removeAttachment,
      getMentionedAgentIds: () => {
        const ids: number[] = []
        for (const match of String(latestContent.current ?? '').matchAll(
          /\]\(mention:\/\/agent\/(\d+)\)/g,
        ))
          ids.push(Number(match[1]))
        return [...new Set(ids)]
      },
    }))
    return React.createElement(
      'div',
      { 'data-testid': 'mention-editor-mock' },
      // Trigger button for onTriggerMention callback
      onTriggerMention
        ? React.createElement(
            'button',
            {
              'data-testid': 'trigger-mention-btn',
              type: 'button',
              onClick: () => (onTriggerMention as () => void)(),
            },
            '@',
          )
        : null,
      React.createElement('textarea', {
        'data-testid': 'mock-editor-textarea',
        defaultValue: content,
        placeholder,
        disabled,
        onChange: (e: any) => {
          latestContent.current = e.target.value
          ;(onChange as (v: string) => void)?.(e.target.value)
        },
        onKeyDown: (e: KeyboardEvent) => {
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
            e.preventDefault()
            const nativeEvent = e.nativeEvent
            if (e.isComposing || nativeEvent.isComposing || e.keyCode === 229) return
            const submitShortcut = onSubmitShortcut as (() => void) | undefined
            submitShortcut?.()
          }
        },
      }),
    )
  })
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
const mockCreateTemporary = vi.fn()
const mockCreateTemporaryFromModelProvider = vi.fn()
const mockCredentialDelete = vi.fn()
const mockCredentialList = vi.fn().mockResolvedValue([])
const mockRepoList = vi.fn().mockResolvedValue([])
const mockAgentCreate = vi.fn()
vi.mock('@/services/agent-client.js', () => ({
  getClient: () => ({
    attachment: { upload: mockUpload },
    credential: {
      list: mockCredentialList,
      createTemporary: mockCreateTemporary,
      createTemporaryFromModelProvider: mockCreateTemporaryFromModelProvider,
      delete: mockCredentialDelete,
    },
    repo: { list: mockRepoList },
    agent: { create: mockAgentCreate },
  }),
}))
function uploaded(file: File, id = 'att-1') {
  return {
    id,
    attachmentRef: `mention://attachment/${id}`,
    filename: file.name,
    mediaType: file.type || 'application/octet-stream',
    sizeBytes: file.size,
  }
}

// ── Constants ──
const PROPS = {
  taskId: 1,
  onSend: vi.fn().mockResolvedValue(true),
  onCloseTask: vi.fn(),
  onReopenTask: vi.fn(),
  sending: false,
  isClosed: false,
  // 流程动作只对负责人可用：本轮用户与 TASK 负责人一致。
  currentUserId: 1,
}
const TASK = {
  id: 1,
  repoId: 1,
  title: 'Task',
  description: '',
  status: 'open' as const,
  agentIds: [1],
  pausedAgentIds: [],
  executorAgentId: 1,
  reviewerAgentId: 1,
  workflowStage: 'discussing' as const,
  privilegedMode: false,
  lastEventId: 1,
  parentTaskId: null,
  parentTitle: null,
  relatedIds: [],
  createdAt: 1,
  updatedAt: 1,
  closedAt: null,
  isRecurring: false,
  recurrenceRule: null,
  dtstart: null,
  nextRunAt: null,
  lastTriggeredAt: null,
  recurringAgentIds: [],
  // 流程动作只对负责人可用：默认让本轮用户是负责人，工作流相关用例与权限无关。
  ownerUserId: 1,
  createdByUserId: 1,
}
const AGENTS = [
  {
    id: 1,
    computerId: 1,
    name: 'Alpha',
    providerId: null,
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 1,
    updatedAt: 1,
  },
  {
    id: 2,
    computerId: 1,
    name: 'Gamma',
    providerId: null,
    builtinModel: '',
    description: '',
    runtimeType: '',
    order: null,
    createdAt: 1,
    updatedAt: 1,
  },
]
const AGENT_PROPS = {
  task: TASK,
  agents: AGENTS,
  currentUserId: 1,
}
// 候选判据依赖 computers store（未删电脑全集）：单测注入 Alpha/Gamma 所在的电脑。
beforeEach(() => {
  useComputerStore.setState({
    computers: [
      {
        id: 1,
        ownerUserId: 1,
        name: '本地电脑',
        reachability: 'online',
        lastSeenAt: 1,
        deletedAt: null,
        createdAt: 1,
        updatedAt: 1,
      },
    ],
  })
})
// 上传登记表是模块级的：每个用例开始都清空，避免上一个用例的在途 / 失败占位漏进来。
beforeEach(() => {
  resetInlineUploadsForTest()
})

const EDITOR = '[data-testid="task-message-editor-container"]'
const SEND_TITLE = '发送（Ctrl/⌘Enter）'
const fn = (name: string, type: string) => new File(['x'], name, { type })

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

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

/** 在隐藏 file input 上触发 change 事件来模拟文件选择 */
function selectFiles(el: Element, files: File[], accept = '') {
  // Find the hidden file input without accept filter (generic file input)
  const inputs = el.querySelectorAll('input[type="file"]')
  let target: HTMLInputElement | null = null
  for (const input of inputs) {
    if (!accept || input.accept === accept) {
      target = input as HTMLInputElement
      break
    }
  }
  if (!target) {
    // Fallback to first file input
    target = el.querySelector('input[type="file"]') as HTMLInputElement
  }
  if (!target) throw new Error('No file input found')

  // jsdom doesn't support DataTransfer; stub FileList via defineProperty
  const fileList = Object.create(FileList.prototype)
  Object.defineProperty(fileList, 'length', { value: files.length })
  for (let i = 0; i < files.length; i++) {
    Object.defineProperty(fileList, i, { value: files[i] })
  }
  Object.defineProperty(target, 'files', { value: fileList, configurable: true })
  fireEvent.change(target)
}

describe('TaskInputBar — 粘贴/拖拽上传', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
    mockUpload.mockImplementation(({ file }) => Promise.resolve(uploaded(file)))
    mockCreateTemporary.mockResolvedValue({
      credentialId: 42,
      name: 'account.env',
      sizeBytes: 6,
      createdAt: 1,
    })
    mockCredentialDelete.mockResolvedValue(undefined)
  })

  it('creates a staged temporary credential only when sending and compensates a failed comment', async () => {
    const file = fn('account.env', 'text/plain')
    const onSend = vi.fn().mockResolvedValue(false)
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '请排查', [
        {
          id: 'local-credential',
          name: 'account.env',
          previewData: '',
          type: 'file',
          size: file.size,
          status: 'staged-temporary-credential',
          file,
        },
      ])
    })
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    expect(mockCreateTemporary).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))

    await waitFor(() =>
      expect(mockCreateTemporary).toHaveBeenCalledWith(
        expect.objectContaining({ taskId: 1, name: 'account.env', contentEncoding: 'base64' }),
      ),
    )
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('请排查\n\n[🔑 account.env](mention://credential/42)'),
    )
    await waitFor(() => expect(mockCredentialDelete).toHaveBeenCalledWith({ id: 42 }))
    expect(useTaskDraftStore.getState().getDraft(1).attachments[0]).toMatchObject({
      status: 'staged-temporary-credential',
      file,
    })
  })

  it('sends pasted temporary credential text as utf8 with fixed name and preserves raw content', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    mockCreateTemporary.mockResolvedValue({
      credentialId: 43,
      name: '临时凭证.txt',
      sizeBytes: 10,
      createdAt: 1,
    })
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '请使用', [
        {
          id: 'pasted-credential',
          name: '临时凭证.txt',
          previewData: '',
          type: 'file',
          size: 10,
          status: 'staged-temporary-credential',
          text: '  ghp_xxx\n',
        },
      ])
    })
    render(<TaskInputBar {...PROPS} onSend={onSend} />)

    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))

    await waitFor(() =>
      expect(mockCreateTemporary).toHaveBeenCalledWith({
        taskId: 1,
        name: '临时凭证.txt',
        content: '  ghp_xxx\n',
        contentEncoding: 'utf8',
      }),
    )
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('请使用\n\n[🔑 临时凭证.txt](mention://credential/43)'),
    )
  })

  it('sends a staged model config by creating a task temporary credential snapshot', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    mockCreateTemporaryFromModelProvider.mockResolvedValue({
      credentialId: 77,
      name: '模型配置 · 智谱 GLM',
      sizeBytes: 120,
      createdAt: 1,
    })
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '用这个模型', [
        {
          id: 'staged-provider',
          name: '智谱 GLM',
          previewData: '',
          type: 'file',
          status: 'staged-temporary-credential',
          modelProviderId: 7,
        },
      ])
    })
    render(<TaskInputBar {...PROPS} onSend={onSend} />)
    expect(screen.getByText('模型配置 · 智谱 GLM')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: SEND_TITLE }))

    await waitFor(() =>
      expect(mockCreateTemporaryFromModelProvider).toHaveBeenCalledWith({
        taskId: 1,
        modelProviderId: 7,
      }),
    )
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        '用这个模型\n\n[🔑 模型配置 · 智谱 GLM](mention://credential/77)',
      ),
    )
    expect(mockCreateTemporary).not.toHaveBeenCalled()
  })

  it('预览图标注完成 → 只替换输入框节点，仍停在原预览', async () => {
    const ref = createRef<TaskInputBarHandle>()
    render(<TaskInputBar ref={ref} {...PROPS} />)

    act(() => {
      ref.current?.annotatePreviewImage({
        src: 'https://server.test/api/attachment/1.png',
        name: '图.png',
        ref: 'mention://attachment/1.png',
      })
    })

    // 进入标注时图已经插进输入框（ready），不是完成时才插
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledWith(
      [
        expect.objectContaining({
          name: '图.png',
          status: 'ready',
          src: 'mention://attachment/1.png',
          sourceRef: 'mention://attachment/1.png',
        }),
      ],
      expect.objectContaining({ atEnd: true }),
    )
    expect(await screen.findByTestId('image-annotation-mock')).toBeInTheDocument()
    fireEvent.click(screen.getByText('完成'))

    await waitFor(() => expect(mockUpload).toHaveBeenCalledOnce())
    const uploadedFile = mockUpload.mock.calls[0][0].file as File
    expect(uploadedFile.name).toBe('图-标注.jpg')
    // 完成只更新这个节点；不再插入第二张，也没有关闭预览的回调
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'ready' }),
      ),
    )
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledTimes(1)
  })

  it('已标注图再标注 → 文件名递增为 -标注2', async () => {
    const ref = createRef<TaskInputBarHandle>()
    render(<TaskInputBar ref={ref} {...PROPS} />)

    act(() => {
      ref.current?.annotatePreviewImage({
        src: 'https://server.test/api/attachment/2.jpg',
        name: '图-标注.jpg',
        ref: 'mention://attachment/2.jpg',
      })
    })

    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledWith(
      [expect.objectContaining({ name: '图-标注.jpg', status: 'ready' })],
      expect.objectContaining({ atEnd: true }),
    )
    expect(await screen.findByTestId('image-annotation-mock')).toBeInTheDocument()
    fireEvent.click(screen.getByText('完成'))

    await waitFor(() => expect(mockUpload).toHaveBeenCalledOnce())
    expect((mockUpload.mock.calls[0][0].file as File).name).toBe('图-标注2.jpg')
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'ready' }),
      ),
    )
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledTimes(1)
  })

  it('复用已标注节点时不改 name / preview，缩略图仍是标注图', () => {
    const ref = createRef<TaskInputBarHandle>()
    editorMethods.findAttachmentKeyBySrc.mockReturnValue('k1')
    render(<TaskInputBar ref={ref} {...PROPS} />)

    act(() => {
      ref.current?.annotatePreviewImage({
        src: 'https://server.test/api/attachment/1.png',
        name: '原图.png',
        ref: 'mention://attachment/1.png',
      })
    })

    // 已有节点已经是标注图：不能再插一张，也不能把 name / preview 改回原图
    expect(editorMethods.insertAttachmentPlaceholders).not.toHaveBeenCalled()
    expect(editorMethods.updateAttachment).not.toHaveBeenCalled()
    editorMethods.findAttachmentKeyBySrc.mockReturnValue(null)
  })

  // ═══ 粘贴 ═══

  it('粘贴图片 → 传完插进正文，不再进附件条', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('ss.png', 'image/png')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      paste(card, cbItems([{ type: 'image/png', file: f }]))
    })

    expect(mockUpload).toHaveBeenCalledTimes(1)
    // 先插占位，再把状态回写成 ready
    // 插入时不抢焦点（focus:false），避免手机上弹键盘
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'ss.png', type: 'image' })],
      { focus: false },
    )
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'ready', src: 'mention://attachment/att-1' }),
      ),
    )
    expect(useTaskDraftStore.getState().drafts[1]?.attachments ?? []).toHaveLength(0)
  })

  it('粘贴纯文本 → 不调用 upload', () => {
    render(<TaskInputBar {...PROPS} />)
    const card = document.querySelector(EDITOR)!
    paste(card, cbItems([{ type: 'text/plain' }]))
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('sending=true → 粘贴跳过', () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('ss.png', 'image/png')
    paste(document.querySelector(EDITOR)!, cbItems([{ type: 'image/png', file: f }]))
    expect(mockUpload).not.toHaveBeenCalled()
  })

  // ═══ 拖拽 ═══

  it('dragEnter 含 Files → 显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    expect(card.querySelector('.text-primary')).toBeTruthy()
  })

  it('dragEnter 不含 Files → 不显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      drag(card, 'dragenter', dt([f], ['text/html']))
    })
    expect(card.querySelector('.text-primary')).toBeNull()
  })

  it('dragEnter/Leave 嵌套计数器正确', async () => {
    render(<TaskInputBar {...PROPS} />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(EDITOR)!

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
    const card = document.querySelector(EDITOR)!

    // 先 dragEnter 设置状态
    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    await act(async () => {
      drag(card, 'drop', dt([f]))
    })

    expect(mockUpload).toHaveBeenCalledTimes(1)
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'ready', src: 'mention://attachment/att-1' }),
      ),
    )
    expect(card.querySelector('.text-primary')).toBeNull()
  })

  it('drop 非图片文件 → 也插进正文，类型是文件条', async () => {
    render(<TaskInputBar {...PROPS} />)
    const pdf = fn('doc.pdf', 'application/pdf')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      drag(card, 'drop', dt([pdf]))
    })
    expect(mockUpload).toHaveBeenCalledTimes(1)
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledWith(
      [expect.objectContaining({ name: 'doc.pdf', type: 'file' })],
      { focus: false },
    )
  })

  it('sending=true → drop 跳过', async () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      drag(card, 'drop', dt([f]))
    })
    expect(mockUpload).not.toHaveBeenCalled()
  })

  it('sending=true → dragEnter 不显示遮罩', async () => {
    render(<TaskInputBar {...PROPS} sending />)
    const f = fn('p.jpg', 'image/jpeg')
    const card = document.querySelector(EDITOR)!

    await act(async () => {
      drag(card, 'dragenter', dt([f]))
    })
    expect(card.querySelector('.text-primary')).toBeNull()
  })
})

describe('TaskInputBar — 多文件上传', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
  })

  it('选择多个文件时一次性插入全部占位并并行发起上传', async () => {
    const first = deferred<ReturnType<typeof uploaded>>()
    const second = deferred<ReturnType<typeof uploaded>>()
    mockUpload.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    await act(async () => {
      selectFiles(editor, [fn('a.pdf', 'application/pdf'), fn('b.pdf', 'application/pdf')])
    })

    expect(mockUpload).toHaveBeenCalledTimes(2)
    const inserted = editorMethods.insertAttachmentPlaceholders.mock.calls[0]?.[0] as Array<{
      name: string
    }>
    expect(inserted.map((item) => item.name)).toEqual(['a.pdf', 'b.pdf'])
    expect((document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('单个文件完成时只回写它自己，其他文件继续上传且仍禁发', async () => {
    const first = deferred<ReturnType<typeof uploaded>>()
    const second = deferred<ReturnType<typeof uploaded>>()
    mockUpload.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    await act(async () => {
      selectFiles(editor, [fn('a.pdf', 'application/pdf'), fn('b.pdf', 'application/pdf')])
    })

    const [aKey, bKey] = editorMethods.insertAttachmentPlaceholders.mock.calls[0]![0].map(
      (item: { key: string }) => item.key,
    )

    await act(async () => {
      first.resolve(uploaded(fn('a.pdf', 'application/pdf'), 'att-a'))
    })

    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        aKey,
        expect.objectContaining({ status: 'ready', src: 'mention://attachment/att-a' }),
      ),
    )
    // 另一个还在传，没有 ready 回写
    expect(editorMethods.updateAttachment).not.toHaveBeenCalledWith(
      bKey,
      expect.objectContaining({ status: 'ready' }),
    )
    expect((document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })

  it('混合成功和失败时保留成功附件并在批次结束后恢复发送', async () => {
    const first = deferred<ReturnType<typeof uploaded>>()
    const second = deferred<ReturnType<typeof uploaded>>()
    mockUpload.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    await act(async () => {
      selectFiles(editor, [fn('a.pdf', 'application/pdf'), fn('b.pdf', 'application/pdf')])
    })
    await act(async () => {
      first.resolve(uploaded(fn('a.pdf', 'application/pdf'), 'att-a'))
      second.reject(new Error('Upload failed'))
    })

    await waitFor(() => {
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'ready', src: 'mention://attachment/att-a' }),
      )
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ status: 'failed' }),
      )
      expect(toast.error).toHaveBeenCalledWith('b.pdf 上传失败')
    })
    // 有失败项时禁发，避免图被静默丢掉
    expect((document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled).toBe(
      true,
    )
  })
})

// ═════════════════════════════════════════════
// 回归测试 — B1/B2/B3 修复验证
// ═════════════════════════════════════════════

describe('TaskInputBar — 回归测试', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
    // 让 Alpha/Gamma 都成为「我自己拥有的」候选（ownership 依赖 computer.ownerUserId）。
    useComputerStore.setState({
      computers: [
        {
          id: 1,
          ownerUserId: 1,
          name: '本地电脑',
          reachability: 'online',
          lastSeenAt: 1,
          deletedAt: null,
          createdAt: 1,
          updatedAt: 1,
        },
      ],
    })
    mockUpload.mockImplementation(({ file }) => Promise.resolve(uploaded(file)))
  })

  it('离开任务后回来，失败占位按原位置插回并继续挡住发送', async () => {
    mockUpload.mockRejectedValue(new Error('Upload failed'))
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '这张图要传上去', [])
    })
    const first = render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    const file = new File(['x'], 'lost.png', { type: 'image/png' })
    selectFiles(first.container, [file], 'image/*')
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('lost.png 上传失败'))
    expect((document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled).toBe(
      true,
    )

    // 切走再回来：登记表里的失败项按 anchor 插回输入框，发送仍必须禁用。
    first.unmount()
    editorMethods.insertAttachmentPlaceholders.mockClear()
    const second = render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    await waitFor(() =>
      expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledWith(
        [expect.objectContaining({ name: 'lost.png', status: 'failed' })],
        expect.objectContaining({ atAnchor: expect.any(Number) }),
      ),
    )
    await waitFor(() =>
      expect(
        (document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled,
      ).toBe(true),
    )
    // 清掉模块级登记表，别把失败状态带给后面的用例。
    second.unmount()
    resetInlineUploadsForTest()
  })

  // ═══ B1: onTriggerMention 回调透传 → Agent picker 打开 ═══

  it('键入 @ 时消费触发字符并打开统一 Agent Sheet', () => {
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)

    // Mock MentionEditor renders a trigger-mention-btn when onTriggerMention is passed
    const triggerBtn = document.querySelector('[data-testid="trigger-mention-btn"]')
    expect(triggerBtn).toBeTruthy()

    // Clicking it should open the Agent mention picker
    fireEvent.click(triggerBtn!)

    expect(editorMethods.consumeMentionTrigger).toHaveBeenCalledTimes(1)
    expect(screen.getByText('@ 团队成员')).toBeInTheDocument()
  })

  it('closed Task 键入 @ 不消费字符也不打开 Agent Sheet', () => {
    render(
      <TaskInputBar {...PROPS} {...AGENT_PROPS} isClosed task={{ ...TASK, status: 'closed' }} />,
    )

    fireEvent.click(screen.getByTestId('trigger-mention-btn'))

    expect(editorMethods.consumeMentionTrigger).not.toHaveBeenCalled()
    // 关闭态仍挂载但 aria-hidden：不应有可访问的对话框
    expect(screen.queryByRole('dialog', { name: '@ 团队成员' })).toBeNull()
  })

  it('open recurring Task 即使暂无 Session 也可打开 Agent Sheet', () => {
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} isRecurring hasSessions={false} />)

    const agentButton = screen.getByRole('button', { name: '@ 成员' })
    expect(agentButton).toBeEnabled()
    fireEvent.click(agentButton)
    expect(screen.getByText('@ 团队成员')).toBeInTheDocument()
  })

  it('点击 Agent 身份后插入 mention、关闭 Sheet，不抢焦点（不弹键盘）', async () => {
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))

    fireEvent.click(screen.getByRole('button', { name: '引用 Gamma' }))

    expect(editorMethods.insertMention).toHaveBeenCalledWith(2, 'Gamma')
    await waitFor(() => expect(editorMethods.focus).not.toHaveBeenCalled())
  })

  it('发送失败时正文原样保留（附件已经在正文里，不再二次拼接）', async () => {
    const onSend = vi.fn().mockResolvedValue(false)
    const text = '保留草稿\n\n![report.pdf](mention://attachment/att-report)'
    useTaskDraftStore.setState({ drafts: { 1: { text, attachments: [] } } })
    render(<TaskInputBar {...PROPS} onSend={onSend} />)
    fireEvent.click(screen.getByTitle(SEND_TITLE))

    await waitFor(() => expect(onSend).toHaveBeenCalledWith(text))
    expect(useTaskDraftStore.getState().drafts[1]).toEqual({ text, attachments: [] })
  })

  it('Boss 确认动作无需评论即可提交', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(
      <TaskInputBar {...PROPS} onSend={onSend} currentWorkflowStage="discussing" task={TASK} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '流程' }))
    fireEvent.click(screen.getByRole('button', { name: '批准实施' }))
    fireEvent.click(screen.getByTitle(SEND_TITLE))

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', 'confirm'))
  })

  it('Boss 回退动作无需填写评论即可提交', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(
      <TaskInputBar {...PROPS} onSend={onSend} currentWorkflowStage="developing" task={TASK} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '流程' }))
    fireEvent.click(screen.getByRole('button', { name: '回到讨论' }))

    expect(screen.getByTitle(SEND_TITLE)).toBeEnabled()
    fireEvent.click(screen.getByTitle(SEND_TITLE))

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('', 'rediscuss'))
  })

  it('Workflow 操作复用评论框提交', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    useTaskDraftStore.setState({ drafts: { 1: { text: '同意按方案实施', attachments: [] } } })
    render(
      <TaskInputBar {...PROPS} onSend={onSend} currentWorkflowStage="discussing" task={TASK} />,
    )

    fireEvent.click(screen.getByRole('button', { name: '流程' }))
    fireEvent.click(screen.getByRole('button', { name: '批准实施' }))

    expect(screen.getByRole('button', { name: '批准实施' })).toBeInTheDocument()
    fireEvent.click(screen.getByTitle(SEND_TITLE))

    await waitFor(() => expect(onSend).toHaveBeenCalledWith('同意按方案实施', 'confirm'))
  })

  // ═══ B2: 上传中 → Send 按钮 disabled + handleSend 防守 ═══

  it('上传中 → Send 按钮 disabled', async () => {
    // Make upload hang (never resolve) to keep uploading state true
    let resolveUpload: ((v: unknown) => void) | null = null
    mockUpload.mockReturnValue(
      new Promise((resolve) => {
        resolveUpload = resolve
      }),
    )

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    // Type some text so the send button is eligible
    await act(async () => {
      const textarea = document.querySelector(
        '[data-testid="mock-editor-textarea"]',
      ) as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: 'hello' } })
    })

    // Trigger file select to start uploading
    const f = fn('test.png', 'image/png')
    await act(async () => {
      selectFiles(editor, [f], 'image/*')
    })

    // Send button should be disabled during upload
    const sendBtn = document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement
    expect(sendBtn).toBeTruthy()
    expect(sendBtn.disabled).toBe(true)

    // Resolve the upload to clean up
    resolveUpload!(uploaded(fn('test.png', 'image/png')))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })
  })

  it('handleSend 防守拦截上传中', async () => {
    const onSend = vi.fn()
    // Make upload hang
    mockUpload.mockReturnValue(new Promise(() => {}))

    render(<TaskInputBar {...PROPS} onSend={onSend} />)
    const editor = document.querySelector(EDITOR)!

    // Set up draft with text so handleSend would normally proceed
    useTaskDraftStore.setState({
      drafts: { 1: { text: 'hello', attachments: [] } },
    })

    // Start an upload
    const f = fn('test.png', 'image/png')
    await act(async () => {
      selectFiles(editor, [f], 'image/*')
    })

    // Try to send — should be blocked
    const sendBtn = document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement
    fireEvent.click(sendBtn)

    // onSend should NOT have been called (blocked by isUploadingRef)
    expect(onSend).not.toHaveBeenCalled()
  })

  it('上传中 → 编辑器与文内引用入口可用，仅发送禁用', async () => {
    let resolveUpload: ((v: unknown) => void) | null = null
    mockUpload.mockReturnValue(
      new Promise((resolve) => {
        resolveUpload = resolve
      }),
    )

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    const f = fn('test.png', 'image/png')
    await act(async () => {
      selectFiles(editor, [f], 'image/*')
    })

    const textarea = document.querySelector(
      '[data-testid="mock-editor-textarea"]',
    ) as HTMLTextAreaElement
    expect(textarea.disabled).toBe(false)
    expect(screen.getByTitle('添加图片')).toBeEnabled()
    expect(screen.getByTitle('添加文件')).toBeEnabled()
    expect(screen.getByTitle('引用凭证')).toBeEnabled()
    expect(screen.getByTitle('引用代码库')).toBeEnabled()
    expect((document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement).disabled).toBe(
      true,
    )

    resolveUpload!(uploaded(f))
    await act(async () => {
      await new Promise((r) => setTimeout(r, 50))
    })
  })

  it('上传中可追加第二批，两批完成前发送一直禁用', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    mockUpload.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!
    const sendBtn = () => document.querySelector(`[title="${SEND_TITLE}"]`) as HTMLButtonElement

    // 先有正文，才谈得上「上传完成后恢复可发送」
    await act(async () => {
      const textarea = document.querySelector(
        '[data-testid="mock-editor-textarea"]',
      ) as HTMLTextAreaElement
      fireEvent.change(textarea, { target: { value: '看图' } })
    })

    await act(async () => {
      selectFiles(editor, [fn('a.png', 'image/png')], 'image/*')
    })
    await act(async () => {
      selectFiles(editor, [fn('b.png', 'image/png')], 'image/*')
    })
    expect(mockUpload).toHaveBeenCalledTimes(2)
    expect(sendBtn().disabled).toBe(true)

    // 两批各自插了占位，且都还在传 → 一直禁发
    expect(editorMethods.insertAttachmentPlaceholders).toHaveBeenCalledTimes(2)

    // 第一批完成、第二批仍在途 → 发送仍禁用；只有它自己回写 ready
    await act(async () => {
      first.resolve(uploaded(fn('a.png', 'image/png'), 'att-a'))
      await new Promise((r) => setTimeout(r, 50))
    })
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ src: 'mention://attachment/att-a' }),
      ),
    )
    expect(sendBtn().disabled).toBe(true)

    await act(async () => {
      second.resolve(uploaded(fn('b.png', 'image/png'), 'att-b'))
      await new Promise((r) => setTimeout(r, 50))
    })
    await waitFor(() =>
      expect(editorMethods.updateAttachment).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ src: 'mention://attachment/att-b' }),
      ),
    )
    expect(sendBtn().disabled).toBe(false)
  })

  // ═══ B3: 上传失败 → toast.error ═══

  it('上传失败 → toast.error 提示', async () => {
    mockUpload.mockRejectedValue(new Error('Upload failed'))

    render(<TaskInputBar {...PROPS} />)
    const editor = document.querySelector(EDITOR)!

    const f = fn('fail.png', 'image/png')
    // Use paste to trigger upload (simpler than file input change since
    // we need to wait for the async upload to reject)
    await act(async () => {
      paste(editor, cbItems([{ type: 'image/png', file: f }]))
    })

    await waitFor(() => {
      expect(toast.error).toHaveBeenCalled()
    })
  })

  describe('发送快捷键', () => {
    function typeDraft(value = '快捷键消息') {
      const textarea = document.querySelector(
        '[data-testid="mock-editor-textarea"]',
      ) as HTMLTextAreaElement
      act(() => {
        fireEvent.change(textarea, { target: { value } })
      })
      return textarea
    }

    it('Ctrl+Enter 发送并阻止换行', () => {
      const onSend = vi.fn()
      render(<TaskInputBar {...PROPS} onSend={onSend} />)
      const textarea = typeDraft()
      const event = createEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })

      act(() => {
        fireEvent(textarea, event)
      })

      expect(onSend).toHaveBeenCalledWith('快捷键消息')
      expect(event.defaultPrevented).toBe(true)
    })

    it('⌘Enter 发送', () => {
      const onSend = vi.fn()
      render(<TaskInputBar {...PROPS} onSend={onSend} />)
      const textarea = typeDraft()

      act(() => {
        fireEvent.keyDown(textarea, { key: 'Enter', metaKey: true })
      })

      expect(onSend).toHaveBeenCalledWith('快捷键消息')
    })

    it('普通 Enter 和 Shift+Enter 不发送', () => {
      const onSend = vi.fn()
      render(<TaskInputBar {...PROPS} onSend={onSend} />)
      const textarea = typeDraft()

      act(() => {
        fireEvent.keyDown(textarea, { key: 'Enter' })
        fireEvent.keyDown(textarea, { key: 'Enter', shiftKey: true })
      })

      expect(onSend).not.toHaveBeenCalled()
    })

    it('IME 组合输入期间 Ctrl+Enter 不发送', () => {
      const onSend = vi.fn()
      render(<TaskInputBar {...PROPS} onSend={onSend} />)
      const textarea = typeDraft()

      act(() => {
        fireEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true, isComposing: true })
      })

      expect(onSend).not.toHaveBeenCalled()
    })

    it('IME 兼容 keyCode=229 时 Ctrl+Enter 不发送', () => {
      const onSend = vi.fn()
      render(<TaskInputBar {...PROPS} onSend={onSend} />)
      const textarea = typeDraft()
      const event = createEvent.keyDown(textarea, { key: 'Enter', ctrlKey: true })
      Object.defineProperty(event, 'keyCode', { value: 229 })

      act(() => {
        fireEvent(textarea, event)
      })

      expect(onSend).not.toHaveBeenCalled()
    })

    it('发送按钮提示快捷键', () => {
      render(<TaskInputBar {...PROPS} />)

      expect(document.querySelector('[title="发送（Ctrl/⌘Enter）"]')).toBeTruthy()
    })
  })

  // ═══ 待发送成员/职责操作 chip（随评论原子生效）═══

  it('新任务 @ 多个 Agent 后可把两个角色分给同一 Agent', () => {
    act(() => {
      useTaskDraftStore
        .getState()
        .setDraft(1, '请 [@Alpha](mention://agent/1) 和 [@Gamma](mention://agent/2) 接手', [])
    })
    render(
      <TaskInputBar
        {...PROPS}
        {...AGENT_PROPS}
        task={{
          ...TASK,
          agentIds: [],
          executorAgentId: null,
          reviewerAgentId: null,
        }}
      />,
    )
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Gamma 为执行者' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Gamma 为审查者' }))

    expect(useTaskDraftStore.getState().getDraft(1).agentChanges).toEqual([
      { action: 'assign_role', role: 'executor', toAgentId: 2 },
      { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
    ])
  })

  it('为被 @ 的非成员独立暂存两个角色且 chip 只显示角色', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    const content = '请 [@Gamma](mention://agent/2) 接手'
    act(() => {
      useTaskDraftStore.getState().setDraft(1, content, [])
    })
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} onSend={onSend} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Gamma 为执行者' }))
    fireEvent.click(screen.getByRole('button', { name: '设 Gamma 为审查者' }))

    expect(screen.getByText('Gamma 设为执行者')).toBeInTheDocument()
    expect(screen.getByText('Gamma 设为审查者')).toBeInTheDocument()
    expect(screen.queryByText(/加入/)).not.toBeInTheDocument()

    fireEvent.keyDown(document, { key: 'Escape' })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    fireEvent.click(document.querySelector('[title="发送（Ctrl/⌘Enter）"]')!)
    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(content, undefined, [
        { action: 'assign_agent', agentId: 2 },
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
      ]),
    )
  })

  it('从草稿删除 @ 后隐藏按钮并清除该非成员的角色暂存', () => {
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '请 [@Gamma](mention://agent/2) 接手', [])
      useTaskDraftStore.getState().setDraftAgentChanges(1, [
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
        { action: 'assign_role', role: 'reviewer', toAgentId: 2 },
      ])
    })
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.getByRole('button', { name: '设 Gamma 为执行者（待发送）' })).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('mock-editor-textarea'), {
      target: { value: '不再交接' },
    })

    expect(screen.queryByRole('button', { name: '设 Gamma 为执行者' })).not.toBeInTheDocument()
    expect(useTaskDraftStore.getState().getDraft(1).agentChanges).toEqual([])
  })

  it('Sheet 暂存操作以 chip 展示并随评论一起发送', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} onSend={onSend} />)
    act(() =>
      useTaskDraftStore.getState().setDraftAgentChanges(1, [
        { action: 'assign_role', role: 'executor', toAgentId: 2 },
        { action: 'pause_agent', agentId: 1 },
      ]),
    )

    expect(screen.getByText('Gamma 设为执行者')).toBeInTheDocument()
    expect(screen.getByText('停用 Alpha')).toBeInTheDocument()

    const content = '请 [@Gamma](mention://agent/2) 接手'
    fireEvent.change(screen.getByTestId('mock-editor-textarea'), {
      target: { value: content },
    })
    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))

    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith(
        content,
        undefined,
        expect.arrayContaining([
          { action: 'assign_role', role: 'executor', toAgentId: 2 },
          { action: 'pause_agent', agentId: 1 },
        ]),
      ),
    )
    // 发送成功后草稿（含 chip）清空
    expect(screen.queryByText('Gamma 设为执行者')).not.toBeInTheDocument()
  })

  it('仅操作无正文也可发送且发送内容为空', async () => {
    const onSend = vi.fn().mockResolvedValue(true)
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} onSend={onSend} />)
    act(() =>
      useTaskDraftStore
        .getState()
        .setDraftAgentChanges(1, [{ action: 'resume_agent', agentId: 1 }]),
    )

    const send = screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' })
    expect(send).toBeEnabled()
    fireEvent.click(send)

    await waitFor(() =>
      expect(onSend).toHaveBeenCalledWith('', undefined, [{ action: 'resume_agent', agentId: 1 }]),
    )
  })

  it('chip 的移除按钮删除对应待发送操作', () => {
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    act(() =>
      useTaskDraftStore.getState().setDraftAgentChanges(1, [{ action: 'pause_agent', agentId: 1 }]),
    )

    fireEvent.click(screen.getByRole('button', { name: '移除待发送操作：停用 Alpha' }))

    expect(screen.queryByText('停用 Alpha')).not.toBeInTheDocument()
    expect(useTaskDraftStore.getState().getDraft(1).agentChanges).toEqual([])
  })

  it('草稿中的待发送操作可整体覆盖写', () => {
    render(<TaskInputBar {...PROPS} {...AGENT_PROPS} />)
    act(() =>
      useTaskDraftStore.getState().setDraftAgentChanges(1, [{ action: 'pause_agent', agentId: 1 }]),
    )

    // 用户改主意：换成恢复（同成员冲突，应替换）
    act(() =>
      useTaskDraftStore
        .getState()
        .setDraftAgentChanges(1, [{ action: 'resume_agent', agentId: 1 }]),
    )

    expect(useTaskDraftStore.getState().getDraft(1).agentChanges).toEqual([
      { action: 'resume_agent', agentId: 1 },
    ])
  })
})

describe('TaskInputBar — 临时凭证关闭态', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    useTaskDraftStore.setState({ drafts: {} })
    mockCreateTemporary.mockResolvedValue({
      credentialId: 42,
      name: 'account.env',
      sizeBytes: 6,
      createdAt: 1,
    })
    mockCredentialDelete.mockResolvedValue(undefined)
  })

  it('任务关闭时把 createTemporary 的 ObjectInUse 映射为关闭提示', async () => {
    const file = fn('account.env', 'text/plain')
    mockCreateTemporary.mockRejectedValueOnce({ code: 'ObjectInUse' })
    act(() => {
      useTaskDraftStore.getState().setDraft(1, '请排查', [
        {
          id: 'local-credential',
          name: 'account.env',
          previewData: '',
          type: 'file',
          size: file.size,
          status: 'staged-temporary-credential',
          file,
        },
      ])
    })
    render(<TaskInputBar {...PROPS} />)
    fireEvent.click(screen.getByRole('button', { name: '发送（Ctrl/⌘Enter）' }))
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('任务已关闭，无法上传临时凭证'))
    expect(mockCredentialDelete).not.toHaveBeenCalled()
  })

  it('任务关闭时不提供临时凭证入口', () => {
    render(<TaskInputBar {...PROPS} isClosed task={TASK} />)
    fireEvent.click(screen.getByTitle('引用凭证'))
    expect(screen.queryByRole('button', { name: /选择文件/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('tab', { name: '临时' })).not.toBeInTheDocument()
  })
})

// ═══ 回归：任务 @ 候选与新建智能体同步（原 agents / eligibleAgents 两份状态漂移）═══

function agentResponse(
  id: number,
  name: string,
  computerId: number,
  ownerStatus: 'active' | 'disabled' = 'active',
) {
  return {
    id,
    computerId,
    name,
    providerId: null,
    builtinModel: '',
    modelId: null,
    modelApi: null,
    reasoningEffort: null,
    toolsMode: null,
    description: '',
    runtimeType: 'claude',
    order: null,
    createdAt: 1,
    updatedAt: 1,
    ownerStatus,
  }
}

function liveComputer(ownerUserId: number) {
  return {
    id: 1,
    ownerUserId,
    name: '本地电脑',
    reachability: 'online' as const,
    lastSeenAt: 1,
    deletedAt: null,
    createdAt: 1,
    updatedAt: 1,
  }
}

const NO_MEMBER_TASK = {
  ...TASK,
  agentIds: [],
  executorAgentId: null,
  reviewerAgentId: null,
}

function AgentHarness({ task = TASK }: { task?: typeof TASK }) {
  const agents = useAgentStore((s) => s.agents)
  return <TaskInputBar {...PROPS} task={task} agents={agents} currentUserId={1} />
}

describe('TaskInputBar — @ 候选（新建 / 停用 / 电脑删除）', () => {
  beforeEach(() => {
    useTaskDraftStore.setState({ drafts: {} })
    useRepoStore.setState({ repos: [] })
    mockAgentCreate.mockReset()
  })

  it('同一会话新建智能体后，任务 @ 候选立即可见', async () => {
    useAgentStore.setState({ agents: [] })
    mockAgentCreate.mockResolvedValue(agentResponse(2, '新智能体', 1))
    render(<AgentHarness />)
    await act(async () => {
      await useAgentStore.getState().addAgent({ name: '新智能体', computerId: 1 })
    })
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.getByRole('button', { name: '引用 新智能体' })).toBeInTheDocument()
  })

  it('owner 已停用的智能体不在 @ 候选', () => {
    useAgentStore.setState({ agents: [agentResponse(2, '停用智能体', 1, 'disabled')] as never })
    render(<AgentHarness task={NO_MEMBER_TASK} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.queryByRole('button', { name: '引用 停用智能体' })).not.toBeInTheDocument()
  })

  it('Computer 已删（不在未删电脑集合）的智能体不在 @ 候选', () => {
    useComputerStore.setState({ computers: [] })
    useAgentStore.setState({ agents: [agentResponse(3, '失联智能体', 99)] as never })
    render(<AgentHarness task={NO_MEMBER_TASK} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.queryByRole('button', { name: '引用 失联智能体' })).not.toBeInTheDocument()
  })

  it('已是任务成员的智能体即使 owner 停用仍可见', () => {
    useAgentStore.setState({ agents: [agentResponse(1, 'Alpha', 1, 'disabled')] as never })
    render(<AgentHarness />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.getByRole('button', { name: '引用 Alpha' })).toBeInTheDocument()
  })

  it('已是任务成员、但其 Computer 已删的智能体仍可见（存量豁免）', () => {
    useComputerStore.setState({ computers: [] })
    useAgentStore.setState({ agents: [agentResponse(1, 'Alpha', 99)] as never })
    render(<AgentHarness />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.getByRole('button', { name: '引用 Alpha' })).toBeInTheDocument()
  })

  it('代码库共享的智能体（owner active、Computer 未删）可 @', () => {
    // Computer 属于别人，只能走「代码库共享」分支
    useComputerStore.setState({ computers: [liveComputer(99)] })
    useAgentStore.setState({ agents: [agentResponse(2, 'Gamma', 1)] as never })
    render(<AgentHarness task={{ ...NO_MEMBER_TASK, teamAgentIds: [2] }} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.getByRole('button', { name: '引用 Gamma' })).toBeInTheDocument()
  })

  it('代码库共享智能体其 Computer 已删 → 不可 @', () => {
    useComputerStore.setState({ computers: [] })
    useAgentStore.setState({ agents: [agentResponse(2, 'Gamma', 1)] as never })
    render(<AgentHarness task={{ ...NO_MEMBER_TASK, teamAgentIds: [2] }} />)
    fireEvent.click(screen.getByRole('button', { name: '@ 成员' }))
    expect(screen.queryByRole('button', { name: '引用 Gamma' })).not.toBeInTheDocument()
  })
})
