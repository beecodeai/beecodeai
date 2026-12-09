/**
 * 图片标注页发出的两个上传请求：完成标注时上传原图、替换成标注图。
 *
 * 不持有 React 状态：pending 文件表由调用方（use-inline-attachment-uploads）持有，
 * 这里只负责请求、节点状态回落与错误提示 —— 调用方据此决定标注页要不要留着。
 */

import { toast } from 'sonner'
import type { MentionEditorRef } from '@/components/mention-editor.js'
import { errorText } from '@/lib/sdk'
import { getClient } from '@/services/agent-client.js'
import { readInlineGroup, supersedeInlineEntry } from './inline-attachment-upload-store.js'

export interface AnnotationUploadContext {
  taskId?: number
  /** 内联附件的分组键 */
  groupKey: string
  /** 只显示本地预览、还没上传的图（截图 → 标注期间） */
  pendingFiles: Map<string, File>
  getEditor: () => MentionEditorRef | null
  /** pending 图数量变化（决定是否挡住发送） */
  setPendingCount: (count: number) => void
}

/** pending 图上传原图（没画标注直接完成）；成功返回 true */
export async function uploadPendingInlineImage(
  ctx: AnnotationUploadContext,
  key: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const file = ctx.pendingFiles.get(key)
  const client = getClient()
  if (!file || !client) {
    console.error('[图片标注] 上传 pending 图失败：文件或客户端缺失', { key })
    if (!signal?.aborted) toast.error('图片还在准备，请稍后重试')
    return false
  }
  // 标注打开期间节点保持干净缩略图：上传状态由标注页页脚承担，不切 uploading
  try {
    const result = await client.attachment.upload({
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      file,
      signal,
    })
    if (signal?.aborted) return false
    ctx.pendingFiles.delete(key)
    ctx.setPendingCount(ctx.pendingFiles.size)
    ctx.getEditor()?.updateAttachment(key, {
      status: 'ready',
      src: result.attachmentRef,
      name: result.filename,
      preview: null,
    })
    return true
  } catch (err) {
    if (signal?.aborted) return false
    if ((err as { code?: string }).code === 'ReadOnlyAccount') {
      console.error('[图片标注] 只读账号拒绝上传原图:', err)
      return false
    }
    console.error('[TaskMessageEditor] 上传 pending 图失败:', err)
    // 失败留在 pending：节点只显示本地图，具体原因由这里 toast 一次
    ctx.getEditor()?.updateAttachment(key, { status: 'pending' })
    toast.error(errorText(err))
    return false
  }
}

/** 标注完成：上传新图并替换该节点的图片；成功返回 true */
export async function replaceInlineImageWithAnnotated(
  ctx: AnnotationUploadContext,
  params: { key: string; file: File; wasPending: boolean; signal?: AbortSignal },
): Promise<boolean> {
  const { key, file, wasPending, signal } = params
  const client = getClient()
  if (!client) {
    console.error('[图片标注] 替换标注图失败：client-missing', { key })
    if (!signal?.aborted) toast.error('输入区未就绪，请稍后重试')
    return false
  }
  // 标注打开期间节点保持干净缩略图：保存状态由标注页页脚承担
  try {
    // 不设应用层超时：慢上传交给传输层，自己再加一层只会把正常慢传误杀成失败
    const result = await client.attachment.upload({
      ...(ctx.taskId ? { taskId: ctx.taskId } : {}),
      file,
      signal,
    })
    if (signal?.aborted) return false
    // 成功：这张节点从此显示标注图，原图那次上传的结果作废
    if (wasPending) {
      ctx.pendingFiles.delete(key)
      ctx.setPendingCount(ctx.pendingFiles.size)
    } else {
      supersedeInlineEntry(ctx.groupKey, key)
    }
    ctx.getEditor()?.updateAttachment(key, {
      status: 'ready',
      src: result.attachmentRef,
      // 名字跟着文件走：调用方传的是「-标注」文件，这里不再写死
      name: file.name,
      // preview 是插入时生成的原始截图 data URL；不清掉，缩略图和再次标注都会用回原图
      preview: null,
    })
    return true
  } catch (err) {
    if (signal?.aborted) return false
    if ((err as { code?: string }).code === 'ReadOnlyAccount') {
      console.error('[图片标注] 只读账号拒绝上传标注图:', err)
      return false
    }
    console.error('[TaskMessageEditor] Replace inline image failed:', err)
    // 失败保留标注页（调用方据此不解散），用户可再点一次完成。
    if (wasPending) {
      // pending：原图本就没上传，失败必须留在 pending，不能变成无 src 的 ready
      ctx.getEditor()?.updateAttachment(key, { status: 'pending' })
    } else {
      // 不 abort 原图上传：它是这张图此刻唯一的 src 来源。
      // 三态回落：还在传 → uploading；已就绪 → ready；原图也失败 → failed
      // （否则会出现「ready 但没有 src」，发送时被序列化静默丢掉）。
      const entry = readInlineGroup(ctx.groupKey).entries.find((item) => item.key === key)
      ctx.getEditor()?.updateAttachment(key, { status: entry?.status ?? 'failed' })
    }
    toast.error(errorText(err))
    return false
  }
}
