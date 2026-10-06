import { v7 } from 'uuid'

/** Generates opaque upload-temporary identities for in-flight uploads. */
export function createUploadTempId(): string {
  return v7()
}
