/**
 * 大文件（>10 MiB）上传的接线：模块级 store 的订阅、任务卡片列表、
 * 确认抽屉 / 详情抽屉的开关，以及「完成后追加到编辑器」的登记。
 */

import type { RefObject } from 'react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useStore } from 'zustand'
import type { MentionEditorRef } from '@/components/mention-editor.js'
import {
  registerLargeFileDraftInserter,
  useLargeFileUploadStore,
} from '@/services/large-file-upload-store.js'
import { type TaskDraftStore, useTaskDraftStore } from '@/services/task-draft-store.js'

export function useLargeFileUploads({
  taskId,
  draftStore,
  editorRef,
}: {
  taskId?: number
  draftStore?: TaskDraftStore
  editorRef: RefObject<MentionEditorRef | null>
}) {
  // ── 大文件上传（模块级 store；切任务/切页面不中断）──
  const largeFileJobs = useStore(useLargeFileUploadStore, (state) => state.jobs)
  const enqueueLargeFiles = useLargeFileUploadStore((state) => state.enqueue)
  const cancelLargeFile = useLargeFileUploadStore((state) => state.cancel)
  const resumeLargeFile = useLargeFileUploadStore((state) => state.resume)
  const retryLargeFile = useLargeFileUploadStore((state) => state.retry)
  const setVisibleTask = useLargeFileUploadStore((state) => state.setVisibleTask)

  // >10 MiB 的文件先确认存到执行者电脑；确认后才进上传队列
  const [pendingLargeFiles, setPendingLargeFiles] = useState<File[] | null>(null)
  const [largeSheetJobId, setLargeSheetJobId] = useState<string | null>(null)

  const taskLargeFiles = useMemo(
    () =>
      taskId
        ? Object.values(largeFileJobs).filter(
            (job) => job.taskId === taskId && job.status !== 'ready',
          )
        : [],
    [largeFileJobs, taskId],
  )
  const largeSheetJob = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined

  // 挂载期间登记「完成后追加到编辑器末尾」；卸载后回落到持久化草稿。
  useEffect(() => {
    if (!taskId) return
    return registerLargeFileDraftInserter(taskId, ({ ref, name }) => {
      const editor = editorRef.current
      if (!editor) return false
      editor.appendWorkfileRef(ref, name)
      return true
    })
  }, [editorRef, taskId])

  // 这个任务的卡片可见时失败不再弹 toast；离开任务页才提示一次。
  useEffect(() => {
    if (!taskId) return
    setVisibleTask(taskId)
    return () => setVisibleTask(null)
  }, [taskId, setVisibleTask])

  // 任务完成（ready 后等插入草稿）或 job 被移除时，抽屉跟着关掉。
  useEffect(() => {
    const job = largeSheetJobId ? largeFileJobs[largeSheetJobId] : undefined
    if (largeSheetJobId && (!job || job.status === 'ready')) setLargeSheetJobId(null)
  }, [largeFileJobs, largeSheetJobId])

  const confirmLargeUpload = useCallback(() => {
    const files = pendingLargeFiles
    setPendingLargeFiles(null)
    if (!files || !taskId) return
    // 没有挂载编辑器时（发送中 / 页面已离开）写进这个任务的持久化草稿。
    enqueueLargeFiles(taskId, files, draftStore ?? useTaskDraftStore)
  }, [draftStore, enqueueLargeFiles, pendingLargeFiles, taskId])

  const cancelLargeUpload = useCallback(() => {
    setPendingLargeFiles(null)
  }, [])

  const handleCancelLargeJob = useCallback(
    (jobId: string) => {
      cancelLargeFile(jobId)
      setLargeSheetJobId(null)
    },
    [cancelLargeFile],
  )

  return {
    taskLargeFiles,
    pendingLargeFiles,
    setPendingLargeFiles,
    confirmLargeUpload,
    cancelLargeUpload,
    largeSheetJob,
    openLargeSheet: setLargeSheetJobId,
    closeLargeSheet: () => setLargeSheetJobId(null),
    handleCancelLargeJob,
    resumeLargeFile,
    retryLargeFile,
  }
}
