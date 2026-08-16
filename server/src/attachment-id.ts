import { v7 } from 'uuid'

/** Generates opaque Attachment and upload-temporary identities. */
export function createAttachmentId(): string {
  return v7()
}
