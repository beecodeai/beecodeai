/**
 * 图片上传压缩：>1MiB 的 JPEG / PNG 默认压到长边 4096、JPEG 0.9。
 *
 * 只处理 JPEG / PNG：其它格式要么浏览器解不了（HEIC/TIFF/PSD），要么已经是压缩格式
 * （WebP/GIF），不在客户端转码。PNG 先读 IHDR / tRNS 判断有没有透明能力；有 alpha 通道
 * 的（Android 截图常见）再做一次 32×32 采样，全不透明就按 JPEG 走——避免把不透明 PNG
 * 整份保留成几 MB。JPEG 不可能透明，直接跳过采样。
 *
 * 编码走 canvas.toDataURL：Android WebView 上 toBlob 实测病态慢（见 canvas-to-jpeg.ts）。
 */

export const IMAGE_COMPRESS_THRESHOLD_BYTES = 1024 * 1024
export const IMAGE_COMPRESS_MAX_EDGE = 4096
export const IMAGE_COMPRESS_JPEG_QUALITY = 0.9

export interface CompressImageResult {
  /** 压缩后的文件；失败 / 不值得压时就是原文件 */
  file: File
  /** 是否真的换成了压缩后的文件 */
  compressed: boolean
  /** 解码 / 编码失败，调用方应提示并回退原图 */
  failed: boolean
}

function extensionOf(name: string): string {
  const match = /\.([^.\\/]+)$/.exec(name)
  return match?.[1]?.toLowerCase() ?? ''
}

function isJpeg(file: File): boolean {
  return file.type === 'image/jpeg' || /^(jpg|jpeg)$/i.test(extensionOf(file.name))
}

function isPng(file: File): boolean {
  return file.type === 'image/png' || /^png$/i.test(extensionOf(file.name))
}

/** 只有 JPEG / PNG 走客户端压缩；HEIC/TIFF/PSD 等按原文件上传。 */
export function isCompressibleImage(file: File): boolean {
  return isJpeg(file) || isPng(file)
}

export function shouldCompressImage(file: File): boolean {
  return isCompressibleImage(file) && file.size > IMAGE_COMPRESS_THRESHOLD_BYTES
}

function compressedName(name: string, extension: 'jpg' | 'png'): string {
  const base = name.replace(/\.[^.\\/]+$/, '') || 'image'
  return `${base}.${extension}`
}

/** PNG 的透明能力：none = 一定不透明，alpha = 有 alpha 通道（像素可能全 255），trns = 有透明色，unknown = 头部读不出来。 */
type PngAlphaState = 'none' | 'alpha' | 'trns' | 'unknown'

/**
 * 读 PNG 头部判断是否可能存在透明：
 * - 无 tRNS 的灰度 / 真彩 / 调色板（color type 0/2/3）一定不透明；
 * - color type 4/6 有 alpha 通道，但像素可能全 255（截图常见），需要再采样；
 * - tRNS 存在就按透明处理，不用猜像素。
 */
async function pngAlphaState(file: File): Promise<PngAlphaState> {
  const bytes = new Uint8Array(await file.slice(0, 64 * 1024).arrayBuffer())
  if (bytes.length < 33) return 'unknown'
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  if (!signature.every((value, index) => bytes[index] === value)) return 'unknown'
  const colorType = bytes[25]
  let offset = 8
  let hasTrns = false
  let sawIdat = false
  while (offset + 8 <= bytes.length) {
    const length =
      ((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)
    const type = String.fromCharCode(
      bytes[offset + 4] ?? 0,
      bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0,
      bytes[offset + 7] ?? 0,
    )
    if (type === 'tRNS') hasTrns = true
    if (type === 'IDAT') {
      sawIdat = true
      break
    }
    if (type === 'IEND') break
    offset += 12 + length
  }
  if (hasTrns) return 'trns'
  if (colorType === 4 || colorType === 6) return 'alpha'
  if (colorType === 0 || colorType === 2 || colorType === 3) return sawIdat ? 'none' : 'unknown'
  return 'unknown'
}

async function loadSource(file: File): Promise<{
  source: CanvasImageSource
  width: number
  height: number
  cleanup: () => void
}> {
  if (typeof createImageBitmap === 'function') {
    try {
      // 默认 imageOrientation=from-image：竖拍照片按浏览器解码后的方向绘制。
      const bitmap = await createImageBitmap(file)
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        cleanup: () => bitmap.close(),
      }
    } catch {
      // Safari / 部分 WebView 对某些格式 createImageBitmap 失败，退回 <img>。
    }
  }
  const url = URL.createObjectURL(file)
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const element = new Image()
      element.onload = () => resolve(element)
      element.onerror = () => reject(new Error('图片解码失败'))
      element.src = url
    })
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      cleanup: () => URL.revokeObjectURL(url),
    }
  } catch (error) {
    URL.revokeObjectURL(url)
    throw error
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, type: 'image/jpeg' | 'image/png'): Blob | null {
  const dataUrl = canvas.toDataURL(
    type,
    type === 'image/jpeg' ? IMAGE_COMPRESS_JPEG_QUALITY : undefined,
  )
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  if (!base64) return null
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index)
  return new Blob([bytes], { type })
}

/** 目标画布上 32×32 采样，任一点 alpha < 255 就认为需要保留透明。 */
function hasVisibleAlpha(canvas: HTMLCanvasElement): boolean {
  const sample = document.createElement('canvas')
  sample.width = 32
  sample.height = 32
  const context = sample.getContext('2d', { willReadFrequently: true })
  if (!context) return true
  context.drawImage(canvas, 0, 0, 32, 32)
  const data = context.getImageData(0, 0, 32, 32).data
  for (let index = 3; index < data.length; index += 4) {
    if ((data[index] ?? 255) < 255) return true
  }
  return false
}

/**
 * 压缩一张图片。失败时返回原文件并标记 failed；压缩结果反而更大时用原图。
 * 调用方只在 shouldCompressImage(file) 为 true 时调用。
 */
export async function compressImageForUpload(file: File): Promise<CompressImageResult> {
  if (!shouldCompressImage(file)) return { file, compressed: false, failed: false }
  let loaded: Awaited<ReturnType<typeof loadSource>> | undefined
  let canvas: HTMLCanvasElement | undefined
  try {
    loaded = await loadSource(file)
    if (!loaded.width || !loaded.height) throw new Error('图片尺寸为空')
    const scale = Math.min(1, IMAGE_COMPRESS_MAX_EDGE / Math.max(loaded.width, loaded.height))
    const width = Math.max(1, Math.round(loaded.width * scale))
    const height = Math.max(1, Math.round(loaded.height * scale))
    canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法创建画布')
    context.imageSmoothingEnabled = true
    context.imageSmoothingQuality = 'high'
    context.drawImage(loaded.source, 0, 0, width, height)
    loaded.cleanup()
    loaded = undefined

    let outputType: 'image/jpeg' | 'image/png' = 'image/jpeg'
    let extension: 'jpg' | 'png' = 'jpg'
    if (isPng(file)) {
      const alphaState = await pngAlphaState(file)
      // tRNS 是透明色，可能只占少量像素，采样会漏；这种直接保留 PNG。
      // 只有 alpha 通道（截图常见全 255）才采样决定要不要转 JPEG。
      const keepAlpha =
        alphaState === 'trns' ||
        alphaState === 'unknown' ||
        (alphaState === 'alpha' && hasVisibleAlpha(canvas))
      if (keepAlpha) {
        outputType = 'image/png'
        extension = 'png'
      }
    }
    const blob = canvasToBlob(canvas, outputType)
    canvas.width = 0
    canvas.height = 0
    canvas = undefined
    if (!blob) throw new Error('图片编码失败')
    // 已经压过、或者压完反而更大：用原图，别做负优化。
    if (blob.size >= file.size) return { file, compressed: false, failed: false }
    const name =
      isJpeg(file) && /^(jpg|jpeg)$/i.test(extensionOf(file.name))
        ? file.name
        : compressedName(file.name, extension)
    return {
      file: new File([blob], name, { type: outputType }),
      compressed: true,
      failed: false,
    }
  } catch (error) {
    console.error('[image-compress] 压缩失败，回退原图', error)
    return { file, compressed: false, failed: true }
  } finally {
    loaded?.cleanup()
    if (canvas) {
      canvas.width = 0
      canvas.height = 0
    }
  }
}
