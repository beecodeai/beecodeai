export const ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024

export function attachmentTooLargeMessage(): string {
  return '长期附件最大 25 MiB'
}
