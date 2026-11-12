/**
 * 内联图片节点只接受「浏览器能解码」的图片。
 *
 * 原因：图片节点点击会直接进标注页，标注页拿不到 naturalWidth 时既没有画布也没有可画区域，
 * 用户只看到白屏 / 「标注图生成失败」。HEIC / TIFF / PSD 在多数 WebView 里解不了，
 * 必须保持文件节点，走现有的「无法预览 + 下载」。
 *
 * 判断顺序：已知可解码 / 不可解码的 MIME + 扩展名直接分流；其他 image/* 才用
 * createImageBitmap 探一次。正常 JPEG/PNG 不额外解码，避免给每张上传图加一次探测耗时。
 */

const DECODABLE_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'image/svg+xml',
  'image/bmp',
  'image/x-ms-bmp',
])

const DECODABLE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'svg', 'bmp'])

const UNDECODABLE_MIME = new Set([
  'image/heic',
  'image/heif',
  'image/tiff',
  'image/x-tiff',
  'image/vnd.adobe.photoshop',
  'image/x-photoshop',
  'image/psd',
])

const UNDECODABLE_EXTENSIONS = new Set(['heic', 'heif', 'tif', 'tiff', 'psd', 'psb'])

const IMAGE_EXTENSIONS = new Set([
  ...DECODABLE_EXTENSIONS,
  ...UNDECODABLE_EXTENSIONS,
  'avif',
  'apng',
])

function extensionOf(name: string): string {
  const match = /\.([^.\\/]+)$/.exec(name)
  return match?.[1]?.toLowerCase() ?? ''
}

/** 是不是图片文件（按 MIME 或已知图片扩展名；不代表浏览器能解码）。 */
export function isImageFile(file: File): boolean {
  return file.type.startsWith('image/') || IMAGE_EXTENSIONS.has(extensionOf(file.name))
}

/** 已知可解码（不探测）。MIME 说解不了时优先信 MIME，避免 HEIC 改名成 .jpg 绕过。 */
export function isKnownDecodableImage(file: File): boolean {
  if (UNDECODABLE_MIME.has(file.type)) return false
  if (DECODABLE_MIME.has(file.type)) return true
  if (UNDECODABLE_EXTENSIONS.has(extensionOf(file.name))) return false
  return DECODABLE_EXTENSIONS.has(extensionOf(file.name))
}

async function probeDecode(file: File): Promise<boolean> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file)
      bitmap.close()
      return true
    } catch {
      return false
    }
  }
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file)
    const image = new Image()
    image.onload = () => {
      URL.revokeObjectURL(url)
      resolve(image.naturalWidth > 0 && image.naturalHeight > 0)
    }
    image.onerror = () => {
      URL.revokeObjectURL(url)
      resolve(false)
    }
    image.src = url
  })
}

/**
 * 这张图片能不能进标注：已知格式直接判定；未知 image/* 才实际解码一次。
 */
export async function isAnnotatableImage(file: File): Promise<boolean> {
  if (!isImageFile(file)) return false
  if (UNDECODABLE_MIME.has(file.type) || UNDECODABLE_EXTENSIONS.has(extensionOf(file.name))) {
    return false
  }
  if (DECODABLE_MIME.has(file.type) || DECODABLE_EXTENSIONS.has(extensionOf(file.name))) return true
  return probeDecode(file)
}
