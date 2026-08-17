import type { InlineExtension } from '@earendil-works/pi-coding-agent'

const NO_VISION_PATTERNS = ['mimo-v2.5-pro', 'deepseek']

const IMAGE_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'gif',
  'bmp',
  'webp',
  'svg',
  'ico',
  'tiff',
  'tif',
  'heic',
  'heif',
  'avif',
])

export function isNoVisionModel(modelId: string): boolean {
  return NO_VISION_PATTERNS.some((pattern) => modelId.toLowerCase().includes(pattern))
}

function isImageFile(filePath: string): boolean {
  const index = filePath.lastIndexOf('.')
  return index >= 0 && IMAGE_EXTENSIONS.has(filePath.slice(index + 1).toLowerCase())
}

export function buildImageReadGuardExtension(modelId: string): InlineExtension | undefined {
  if (!isNoVisionModel(modelId)) return undefined

  return {
    name: 'beecodeai-image-read-guard',
    factory(pi) {
      pi.on('tool_call', (event) => {
        if (event.toolName !== 'read') return undefined
        const filePath = (event.input as { path?: unknown }).path
        if (typeof filePath !== 'string' || !isImageFile(filePath)) return undefined
        return {
          block: true,
          reason: `This model does not support visual understanding and cannot read image files. Blocked: ${filePath}`,
        }
      })
    },
  }
}
