import { IMAGE_COMPRESS_JPEG_QUALITY } from './image-compress'

/**
 * canvas → JPEG Blob。
 *
 * 不用 canvas.toBlob：实测在 Android WebView 上，1222×1881 的画布 toBlob 要 4.1 秒
 * （同一个画布 toDataURL 只要 115 毫秒，编码器没问题，是 toBlob 这条路径病态慢）。
 * 截图和标注导出都走这里，避免每次操作卡好几秒。
 */
export async function canvasToJpegBlob(
  canvas: HTMLCanvasElement,
  quality = IMAGE_COMPRESS_JPEG_QUALITY,
): Promise<Blob | null> {
  const dataUrl = canvas.toDataURL('image/jpeg', quality)
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  if (!base64) return null
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return new Blob([bytes], { type: 'image/jpeg' })
}

/**
 * 合成画布 → JPEG，失败必须留下原因。
 *
 * 编码失败（跨域图污染画布、toDataURL 抛 SecurityError 等）以前在组件里被静默吞掉，
 * 用户只看到一句「标注图生成失败」，查不出是跨域还是编码器异常。这里统一打一条日志
 * 再返回 null：调用方的行为不变（null 即失败），诊断日志里能看到原因。
 */
export async function safeEncode(
  canvas: HTMLCanvasElement,
  quality = IMAGE_COMPRESS_JPEG_QUALITY,
): Promise<Blob | null> {
  try {
    return await canvasToJpegBlob(canvas, quality)
  } catch (err) {
    console.error('[ImageAnnotation] 合成标注图失败:', err)
    return null
  }
}
