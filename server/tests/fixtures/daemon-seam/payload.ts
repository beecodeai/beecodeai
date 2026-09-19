import { createHash } from 'node:crypto'

/** walking skeleton 两端共享的固定夹具，避免测试与 fixture 各写一份。 */
export const SEAM_SESSION_ID = 424242
export const SEAM_BINARY_PAYLOAD = 'seam-binary-payload-中🙂'

/** 大文件用例的 canonicalPath；fixture 见到它就返回确定性大流。 */
export const SEAM_LARGE_PATH = '/seam/large.bin'
export const SEAM_LARGE_CHUNK_BYTES = 64 * 1024

/**
 * 确定性大流：第 i 字节 = i % 251。生成器只持有单个 chunk，
 * 用来验证隧道背压而不是在 fixture 里预先分配整个 payload。
 */
export function seamLargeStream(
  sizeBytes: number,
  onCancel?: () => void,
): ReadableStream<Uint8Array> {
  let offset = 0
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= sizeBytes) {
        controller.close()
        return
      }
      const length = Math.min(SEAM_LARGE_CHUNK_BYTES, sizeBytes - offset)
      const chunk = Buffer.allocUnsafe(length)
      for (let index = 0; index < length; index += 1) chunk[index] = (offset + index) % 251
      offset += length
      controller.enqueue(chunk)
    },
    cancel() {
      onCancel?.()
    },
  })
}

/** 用同一确定性规则本地复算期望 sha256，测试只做「收到字节 == 生成器字节」。 */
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
