/**
 * TaskMessageEditor — 共享输入编辑器/附件组件
 *
 * 从 task-input-bar 提取，被任务详情页和创建/编辑表单页复用。
 *
 * 功能：
 * - MentionEditor (TipTap) 带 @mention 品类过滤
 * - 图片/文件上传按钮 + 隐藏 input
 * - 附件预览区（图片缩略图 + 文件类型图标，可删除）
 * - 拖放上传 / 粘贴图片上传
 * - 凭证 Picker（自包含）
 * - children slot 用于右侧操作按钮（如 Send）
 *
 * 具体实现按职责拆在同目录的模块里，这个文件只做组合与对外接口：
 * - use-task-message-editor-file-intake：选文件 / 粘贴 / 拖放，以及压缩确认与大文件分流
 * - use-inline-attachment-uploads：内联占位、上传登记表接线、图片标注入口
 * - use-large-file-uploads：>10 MiB 大文件队列与抽屉
 * - task-message-editor-attachment-strip / task-message-editor-action-bar：附件条与工具行
 */
import { KeyRound, X } from 'lucide-react'
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
} from 'react'
import { MentionEditor, type MentionEditorRef } from '@/components/mention-editor.js'
import { type PickerItem, PickerModal } from '@/components/picker-modal.js'
import { RepoPicker } from '@/components/repo-picker.js'
import { ImageUploadSheet } from '@/components/tasks/image-upload-sheet.js'
import { InlineAttachmentUploadSheet } from '@/components/tasks/inline-attachment-upload-sheet.js'
import {
  LargeFileUploadConfirmSheet,
  LargeFileUploadSheet,
} from '@/components/tasks/large-file-upload-sheet.js'
import { TaskMessageEditorActionBar } from '@/components/tasks/task-message-editor-action-bar.js'
import { TaskMessageEditorAttachmentStrip } from '@/components/tasks/task-message-editor-attachment-strip.js'
import { TemporaryCredentialForm } from '@/components/tasks/temporary-credential-form.js'
import { useInlineAttachmentUploads } from '@/components/tasks/use-inline-attachment-uploads.js'
import { useLargeFileUploads } from '@/components/tasks/use-large-file-uploads.js'
import { useStagedAttachments } from '@/components/tasks/use-staged-attachments.js'
import { useTaskMessageEditorFileIntake } from '@/components/tasks/use-task-message-editor-file-intake.js'
import type { RepoListResponse } from '@/lib/schemas/repos-api.js'
import { cn } from '@/lib/utils'
import { getClient } from '@/services/agent-client.js'
import { isStagedModelProviderAttachment } from '@/services/task-draft-store.js'
import { isTouchPrimary } from '@/utils/platform'
import type { TaskMessageEditorProps, TaskMessageEditorRef } from './task-message-editor-types.js'
import { useCredentialCandidates } from './use-credential-candidates.js'
import {
  parseModelProviderPickerId,
  useModelProviderCandidates,
} from './use-model-provider-candidates.js'

export type {
  TaskMessageEditorProps,
  TaskMessageEditorRef,
} from './task-message-editor-types.js'

export const TaskMessageEditor = forwardRef<TaskMessageEditorRef, TaskMessageEditorProps>(
  function TaskMessageEditor(
    {
      text,
      onTextChange,
      placeholder = '输入评论...',
      taskId,
      allowTemporaryCredentials = false,
      attachments = [],
      onAttachmentsChange,
      disabled = false,
      longTextPaste = true,
      allowedCategories,
      repoId,
      teamId,
      children,
      onTriggerMention,
      onUploadingChange,
      onSubmitShortcut,
      belowAttachments,
      onScreenshot,
      annotating = false,
      onInlineImageAnnotate,
      onInlineImageRemoved,
      onAttachmentPreview,
      draftStore,
      leadingActions,
      fillHeight = false,
      persistUploads = false,
      uploadCacheKey,
      focusAfterInsert = false,
    },
    ref,
  ) {
    const temporaryCredentialInputRef = useRef<HTMLInputElement>(null)
    const editorRef = useRef<MentionEditorRef>(null)

    const largeFiles = useLargeFileUploads({ taskId, draftStore, editorRef })
    const inline = useInlineAttachmentUploads({
      editorRef,
      text,
      taskId,
      persistUploads,
      uploadCacheKey,
      focusAfterInsert,
      annotating,
      onInlineImageAnnotate,
      onInlineImageRemoved,
      onAttachmentPreview,
      longTextPaste,
    })
    const intake = useTaskMessageEditorFileIntake({
      taskId,
      disabled,
      uploadInline: inline.uploadInline,
      onLargeFiles: largeFiles.setPendingLargeFiles,
    })

    // 上传中 / 失败都挡住发送：失败没处理就发出去，附件会静默丢。
    // 大文件不挡（现有行为），传完落正文末尾。
    // pending（截图进标注、还没上传的图）也要挡：没有 src 的节点发送时会被序列化丢掉
    useEffect(() => {
      const blocked =
        inline.inlineSnapshot.uploading > 0 ||
        inline.inlineSnapshot.failed > 0 ||
        inline.inlinePreparing > 0 ||
        inline.pendingRenderCount > 0 ||
        intake.pendingUpload !== null
      onUploadingChange?.(Boolean(blocked))
    }, [
      inline.inlinePreparing,
      inline.inlineSnapshot.failed,
      inline.inlineSnapshot.uploading,
      inline.pendingRenderCount,
      intake.pendingUpload,
      onUploadingChange,
    ])

    const [credentialPickerOpen, setCredentialPickerOpen] = useState(false)

    // 候选 = 本人个人凭证 + 所有可见团队凭证（未冻结、未删除）；teamId 只用于推导默认自动集合。
    // task 作用域临时凭证不进 picker，只从「临时」tab 添加。
    // 过滤/排序与取数统一在 useCredentialCandidates + credential-store（唯一实现）。
    const credentialPickerEnabled =
      allowedCategories === undefined || allowedCategories.includes('credential')
    const credentialCandidates = useCredentialCandidates(teamId ?? null, credentialPickerEnabled)
    // 模型配置始终是最后一个分组；只有已有任务且可创建临时凭证时才出现。
    const modelProviderGroup = useModelProviderCandidates(
      credentialPickerEnabled && taskId !== undefined && allowTemporaryCredentials,
    )
    const pickerGroups = useMemo(
      () =>
        modelProviderGroup
          ? [...credentialCandidates.groups, modelProviderGroup]
          : credentialCandidates.groups,
      [credentialCandidates.groups, modelProviderGroup],
    )

    // ── Repo Picker ──

    const [repoPickerOpen, setRepoPickerOpen] = useState(false)
    const [repos, setRepos] = useState<RepoListResponse[]>([])

    // Fetch repos (unconditional like credential; allowedCategories only
    // controls whether mentions are rendered as chips vs plain text)
    useEffect(() => {
      const client = getClient()
      if (!client) return
      client.repo
        .list()
        .then(setRepos)
        .catch(() => {
          // Ignore errors
        })
    }, [])

    const staged = useStagedAttachments({
      taskId,
      disabled,
      attachments,
      onAttachmentsChange,
    })

    // ── Credential Picker ──
    // 候选（团队凭证在前、个人在后，带归属标签）统一由 useCredentialCandidates 从 store 派生。

    // 插入引用后把焦点交还输入框：桌面否则 Ctrl/⌘+Enter 收不到；
    // 手机端默认保持现状（不主动回焦），创建层用 focusAfterInsert 反过来。
    const focusEditorAfterPicker = useCallback(() => {
      if (isTouchPrimary() && !focusAfterInsert) return
      editorRef.current?.focus()
    }, [focusAfterInsert])

    const handleCredentialPick = useCallback(
      (item: PickerItem) => {
        const modelProviderId = parseModelProviderPickerId(item.id)
        if (modelProviderId !== null) {
          staged.handleModelProviderSelect({ id: modelProviderId, name: item.label })
          focusEditorAfterPicker()
          return
        }
        if (typeof item.id !== 'number') return
        editorRef.current?.insertCredentialMention(item.id, item.label)
        focusEditorAfterPicker()
      },
      [focusEditorAfterPicker, staged],
    )

    // ── Repo Picker ──

    const handleRepoPick = useCallback(
      (id: number | null) => {
        if (id === null) return
        const repo = repos.find((item) => item.id === id)
        editorRef.current?.insertRepoMention(id, repo?.name ?? '')
        focusEditorAfterPicker()
      },
      [repos, focusEditorAfterPicker],
    )

    useImperativeHandle(ref, () => ({
      appendText: (nextText: string) => {
        editorRef.current?.appendText(nextText)
      },
      // 分享路径只把 ≤10 MiB 的文件读成 File 交进来；大文件直接进队列，不经过编辑器。
      attachSharedFiles: async (files: File[]) => {
        if (files.length === 0) return
        await inline.uploadInline(files, { original: false })
      },
      insertImageAndUpload: inline.insertImageAndUpload,
      insertPendingImage: inline.insertPendingImage,
      insertReadyImage: inline.insertReadyImage,
      ensureReadyImage: inline.ensureReadyImage,
      uploadPendingImage: inline.uploadPendingImage,
      replaceInlineImage: inline.replaceInlineImage,
      removeAttachment: inline.removeAttachment,
      insertMention: (agentId: number, label?: string) => {
        editorRef.current?.insertMention(agentId, label)
      },
      insertUserMention: (userId: number, label?: string) => {
        editorRef.current?.insertUserMention(userId, label)
      },
      consumeMentionTrigger: () => {
        editorRef.current?.consumeMentionTrigger?.()
      },
      getMentionedAgentIds: () => editorRef.current?.getMentionedAgentIds?.() ?? [],
      focus: (options) => {
        editorRef.current?.focus(options)
      },
      blur: () => {
        // 只收起自己的输入焦点：不能把焦点在别处（如弹层输入框）的 activeElement 也 blur 掉
        const active = document.activeElement
        if (active instanceof HTMLElement && active.closest('.ProseMirror')) active.blur()
      },
    }))

    // ── Rendering ──

    return (
      <div
        className={cn('relative', fillHeight && 'flex h-full min-h-0 flex-col')}
        data-testid="task-message-editor-container"
        onPaste={intake.handlePaste}
        onDragOver={intake.handleDragOver}
        onDragEnter={intake.handleDragEnter}
        onDragLeave={intake.handleDragLeave}
        onDrop={intake.handleDrop}
      >
        {/* Drag overlay */}
        {intake.isDragging && (
          <div className="absolute inset-0 z-50 rounded-xl border-2 border-primary border-dashed bg-primary/10 flex items-center justify-center gap-2 pointer-events-none">
            <span className="text-[15px] font-medium text-primary">释放以添加图片或文件</span>
          </div>
        )}

        {/* Hidden file inputs */}
        <input
          ref={intake.imageInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={intake.handleImageChange}
        />
        <input
          ref={intake.fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={intake.handleFileChange}
        />
        <input
          ref={temporaryCredentialInputRef}
          data-testid="temporary-credential-input"
          type="file"
          className="hidden"
          onChange={staged.handleTemporaryCredentialChange}
        />

        <TaskMessageEditorAttachmentStrip
          attachments={attachments}
          disabled={disabled}
          largeFiles={largeFiles.taskLargeFiles}
          onRemove={staged.removeStaged}
          onOpenLargeFile={largeFiles.openLargeSheet}
        />
        {attachments.some(isStagedModelProviderAttachment) && (
          <div className="flex items-center gap-1.5 pb-1">
            {attachments.filter(isStagedModelProviderAttachment).map((attachment) => (
              <div
                key={attachment.id}
                className="flex max-w-full items-center gap-1.5 rounded-full bg-[#F5F5F5] py-1 pl-2.5 pr-1 text-[13px] font-medium text-[#333]"
              >
                <KeyRound size={13} className="shrink-0 text-[#666]" />
                <span className="min-w-0 truncate">模型配置 · {attachment.name}</span>
                <button
                  type="button"
                  onClick={() => staged.removeStaged(attachment.id)}
                  disabled={disabled}
                  aria-label={'移除模型配置：' + attachment.name}
                  className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[#E5E5E5] text-[#666] disabled:opacity-50"
                >
                  <X size={10} />
                </button>
              </div>
            ))}
          </div>
        )}
        {belowAttachments}

        {/* Editor */}
        <div
          className={cn(
            'pt-1 pb-1',
            fillHeight &&
              'min-h-0 flex-1 overflow-hidden [&_.mention-editor-wrapper]:h-full [&_.mention-editor-wrapper>div]:h-full [&_.mention-editor-content]:h-full [&_.mention-editor-content]:max-h-none',
          )}
        >
          <MentionEditor
            ref={editorRef}
            content={text}
            onChange={onTextChange}
            onTriggerMention={onTriggerMention}
            placeholder={placeholder}
            disabled={disabled}
            allowedCategories={allowedCategories}
            onSubmitShortcut={onSubmitShortcut}
            inlineAttachments={{ actions: inline.inlineActionsRef }}
          />
        </div>

        <TaskMessageEditorActionBar
          leadingActions={leadingActions}
          disabled={disabled}
          showCredential={!allowedCategories || allowedCategories.includes('credential')}
          onPickImage={intake.pickImage}
          onPickFile={intake.pickFile}
          onOpenCredentialPicker={() => setCredentialPickerOpen(true)}
          onOpenRepoPicker={() => setRepoPickerOpen(true)}
          onScreenshot={onScreenshot}
          annotating={annotating}
        >
          {children}
        </TaskMessageEditorActionBar>

        {/* Credential Picker: 分组凭证（当前团队 / 个人 / 其他团队）/ 临时（添加临时凭证表单） */}
        <PickerModal
          visible={credentialPickerOpen}
          title="引用凭证"
          primaryTabLabel="凭证"
          secondaryTab={
            taskId && allowTemporaryCredentials
              ? {
                  label: '临时',
                  content: (
                    <TemporaryCredentialForm
                      key={credentialPickerOpen ? 'picker-open' : 'picker-closed'}
                      onPickFile={() => {
                        setCredentialPickerOpen(false)
                        temporaryCredentialInputRef.current?.click()
                      }}
                      onPasteConfirm={(content) => {
                        staged.handleTemporaryCredentialPaste(content)
                        setCredentialPickerOpen(false)
                      }}
                    />
                  ),
                }
              : undefined
          }
          groups={pickerGroups}
          loading={!credentialCandidates.loaded}
          onSelect={handleCredentialPick}
          searchable
          searchPlaceholder="搜索凭证"
          searchEmptyText="没有找到匹配的凭证"
          onClose={() => setCredentialPickerOpen(false)}
          emptyText="暂无可用凭证"
          // 双 tab（凭证 / 临时）+ 搜索 + 分组：富选择器，桌面走 512 内容对话框。
          desktopDialog
        />

        {/* 三个上传层常驻、由开关驱动关闭：关闭瞬间卸载会吞掉抽屉的收起动画。 */}
        <ImageUploadSheet
          open={intake.pendingUpload !== null}
          files={intake.pendingUpload ?? []}
          onCancel={intake.cancelPendingUpload}
          onUpload={intake.confirmPendingUpload}
        />

        <LargeFileUploadConfirmSheet
          open={largeFiles.pendingLargeFiles !== null}
          files={largeFiles.pendingLargeFiles ?? []}
          onCancel={largeFiles.cancelLargeUpload}
          onConfirm={largeFiles.confirmLargeUpload}
        />

        <LargeFileUploadSheet
          open={largeFiles.largeSheetJob != null}
          job={largeFiles.largeSheetJob ?? null}
          onClose={largeFiles.closeLargeSheet}
          onCancel={() => {
            if (largeFiles.largeSheetJob)
              largeFiles.handleCancelLargeJob(largeFiles.largeSheetJob.id)
          }}
          onResume={() => {
            if (largeFiles.largeSheetJob) largeFiles.resumeLargeFile(largeFiles.largeSheetJob.id)
          }}
          onRetry={() => {
            if (largeFiles.largeSheetJob) largeFiles.retryLargeFile(largeFiles.largeSheetJob.id)
          }}
        />

        <InlineAttachmentUploadSheet
          groupKey={inline.inlineGroupKey}
          entryKey={inline.detailTarget?.key ?? null}
          nodeName={inline.detailTarget?.name}
          onRemoveNode={() => {
            if (inline.detailTarget) editorRef.current?.removeAttachment?.(inline.detailTarget.key)
          }}
          onClose={() => inline.setDetailTarget(null)}
        />

        {/* Repo Picker */}
        <RepoPicker
          visible={repoPickerOpen}
          title="引用代码库"
          repos={repos}
          disabledId={repoId ?? null}
          teamId={teamId ?? null}
          groupByTeam
          currentLast
          currentLabel="当前任务"
          subtitle="description"
          onSelect={handleRepoPick}
          onClose={() => setRepoPickerOpen(false)}
        />
      </div>
    )
  },
)
TaskMessageEditor.displayName = 'TaskMessageEditor'
