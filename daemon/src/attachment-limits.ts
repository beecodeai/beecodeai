/** 长期附件上传上限：更大的文件走任务电脑上的工作区文件，不存服务器。 */
export const ATTACHMENT_UPLOAD_MAX_BYTES = 10 * 1024 * 1024

/** 历史上传上限是 25 MiB；下载保留旧上限，已上传的附件继续可读。 */
export const ATTACHMENT_READ_MAX_BYTES = 25 * 1024 * 1024

export function attachmentUploadTooLargeMessage(): string {
  return '长期附件最大 10 MiB，更大的文件请用 workfile 上传'
}

export function attachmentReadTooLargeMessage(): string {
  return '附件超过 25 MiB 上限'
}
