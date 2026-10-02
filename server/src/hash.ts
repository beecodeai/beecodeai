import { createHash } from 'node:crypto'

/** SHA-256 摘要（Buffer）：token / code 哈希的唯一实现。 */
export function sha256(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}
