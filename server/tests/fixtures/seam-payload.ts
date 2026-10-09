import { createHash } from 'node:crypto'

/**
 * Server 侧 seam 测试期望：固定夹具常量与本地 digest oracle。
 *
 * 只属于 server 测试；daemon 夹具通过 spawn env 接收这些常量并自带大流生成器，
 * 两侧靠 digest 断言对齐，不互相 import。
 */
export const SEAM_SESSION_ID = 424242
export const SEAM_BINARY_PAYLOAD = 'seam-binary-payload-中🙂'

/** 大文件用例的 canonicalPath；daemon 夹具见到它就返回确定性大流。 */
export const SEAM_LARGE_PATH = '/seam/large.bin'
export const SEAM_LARGE_CHUNK_BYTES = 64 * 1024

/** 用与 daemon 生成器相同的确定性规则本地复算期望 sha256：第 i 字节 = i % 251。 */
export function seamLargeDigest(sizeBytes: number): string {
  const hash = createHash('sha256')
  const chunk = Buffer.allocUnsafe(SEAM_LARGE_CHUNK_BYTES)
  let offset = 0
  while (offset < sizeBytes) {
    const length = Math.min(SEAM_LARGE_CHUNK_BYTES, sizeBytes - offset)
    for (let index = 0; index < length; index += 1) chunk[index] = (offset + index) % 251
    hash.update(chunk.subarray(0, length))
    offset += length
  }
  return hash.digest('hex')
}
