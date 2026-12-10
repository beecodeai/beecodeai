/**
 * TaskMessageEditor 的对外类型：组件 props 与 ref 方法。
 *
 * 单独成文件是因为这四个消费方（任务输入区 / 评论 / 待办编辑 / 创建层）
 * 和 use-image-annotation 都只依赖这份契约；实现拆分时它不需要跟着动。
 */
import type { AttachmentPreviewRequestHandler } from '@/components/attachment-preview/types.js'
import type { TaskDraftAttachment, TaskDraftStore } from '@/services/task-draft-store.js'

export interface TaskMessageEditorRef {
  /** 系统分享带来的文字：追加到正文末尾，不整段重设（保护在途附件占位） */
  appendText: (text: string) => void
  /**
   * 系统分享带来的文件：≤10 MiB 走现有附件上传，>10 MiB 直接进大文件队列。
   * 与手动选文件不同，不再弹「上传大文件?」确认——用户在分享时已经确认过。
   */
  attachSharedFiles: (files: File[]) => Promise<void>
  /** 插入一张图片并后台上传；返回节点 key（上传中占位已插入） */
  insertImageAndUpload: (file: File, preview?: string) => string | null
  /** 插入一张只显示本地预览的图片节点（暂不上传，等标注完成）；返回 key */
  insertPendingImage: (file: File, preview?: string) => string | null
  /** 按 canonical 引用插入一张已就绪的图片节点（预览入口，不上传）；返回 key */
  insertReadyImage: (ref: string, name: string, preview?: string) => string | null
  /** 预览入口：已有同一 canonical 引用的图就复用，否则插入；返回 key + 是否新建 */
  ensureReadyImage: (
    ref: string,
    name: string,
    preview?: string,
  ) => { key: string; created: boolean } | null
  /** 上传 pending 节点的原图（没画标注直接完成）；成功返回 true */
  uploadPendingImage: (key: string, signal?: AbortSignal) => Promise<boolean>
  /** 用新图替换指定节点的图片（标注完成）；成功返回 true */
  replaceInlineImage: (key: string, file: File, signal?: AbortSignal) => Promise<boolean>
  /** 按 key 删除节点（取消本次新建的图） */
  removeAttachment: (key: string) => void
  /** 把指定附件节点替换成原文（长文本粘贴撤销） */
  replaceAttachmentWithText: (key: string, text: string) => void
  /** 主动收起输入焦点（截图后进标注页时用，避免键盘把内容区压小） */
  blur: () => void
  /** Insert an agent mention chip at the current cursor position */
  insertMention: (agentId: number, label?: string) => void
  /** Insert a human member mention chip at the current cursor position */
  insertUserMention: (userId: number, label?: string) => void
  consumeMentionTrigger: () => void
  /** 正文里出现的智能体 mention，按出现顺序、去重（提交时译成 assign_agent）。 */
  getMentionedAgentIds: () => number[]
  focus: (options?: { atEnd?: boolean }) => void
}

export interface TaskMessageEditorProps {
  /** Editor text content */
  text: string
  /** Called when editor content changes */
  onTextChange: (text: string) => void
  /** Editor placeholder */
  placeholder?: string
  /** Task that owns uploaded attachments */
  taskId?: number
  /** Enable the Task-detail-only temporary credential upload action. */
  allowTemporaryCredentials?: boolean
  /**
   * 暂存附件（附件条）。只有任务评论输入区的「临时凭证」还用这条通道；
   * 图片 / 文件走内联附件（inlineAttachments），不再进这里。
   */
  attachments?: TaskDraftAttachment[]
  /** Called when attachments change (functional-safe: always use ref internally) */
  onAttachmentsChange?: (attachments: TaskDraftAttachment[]) => void
  /** Disable editor and buttons */
  disabled?: boolean
  /** 长文本粘贴自动转附件；默认开启（评论 / 新建任务 / 编辑描述统一） */
  longTextPaste?: boolean
  /** Restrict mention categories. undefined = allow all. */
  allowedCategories?: ('agent' | 'credential' | 'repo' | 'user')[]
  /** Current task's repo ID — used to gray out in picker */
  repoId?: number
  /** Current task's team ID — derives default auto credentials */
  teamId?: number
  /** Rendered on the right side of the action bar (e.g., Send button) */
  children?: React.ReactNode
  /** Called when user types @ in the editor (for Agent picker trigger) */
  onTriggerMention?: () => void
  /** Called when uploading state changes (for parent to disable send/submit) */
  onUploadingChange?: (uploading: boolean) => void
  /** Task-specific Mod-Enter action for the embedded MentionEditor. */
  onSubmitShortcut?: () => void
  /** Rendered directly below the attachment preview strip (e.g., staged agent-op chips) */
  belowAttachments?: React.ReactNode
  /** 点截图按钮（工具行取景框）；不传则不渲染这个按钮 */
  onScreenshot?: () => void
  /** 标注中：截图按钮置灰 */
  annotating?: boolean
  /** 点草稿里的内联图：交给标注页（不传则走普通预览） */
  onInlineImageAnnotate?: (item: { key: string; src: string; name: string }) => void
  /** 输入框里正在标注的图被删除（退格 / ✕）：通知上层关闭标注 */
  onInlineImageRemoved?: (key: string) => void
  /** 点内联项时打开预览（任务详情页传入现有 handlePreviewRequest） */
  onAttachmentPreview?: AttachmentPreviewRequestHandler
  /** 大文件上传完成后没有挂载编辑器时，把引用写进这个任务的持久化草稿 */
  draftStore?: TaskDraftStore
  /** 工具栏最左侧的自定义动作（创建层的 @ 成员） */
  leadingActions?: React.ReactNode
  /** 撑满父容器高度（桌面右栏整页的创建层用）；默认随内容高度 */
  fillHeight?: boolean
  /** 卸载时不让上传中止：创建层 / 任务评论离开页面后仍在后台传 */
  persistUploads?: boolean
  /**
   * 内联附件的分组键（评论 `comment:<scope>:<taskId>`、创建层 `create:<userId>`、
   * 编辑页 `edit:<taskId>`）：同一键的占位共用一个上传登记表。
   */
  uploadCacheKey?: string
  /**
   * 插入引用 / 附件后把焦点交还编辑器。
   *
   * 创建层 opt-in（创建是一次写作，选完接着写）；默认 false，保持评论现状
   * （触摸设备选完引用不回焦，避免浏览时才点开选择器的用户被弹出键盘）。
   */
  focusAfterInsert?: boolean
}
