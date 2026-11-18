import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { canvasToJpegBlob } from '@/components/tasks/canvas-to-jpeg.js'
import {
  IMAGE_COMPRESS_JPEG_QUALITY,
  IMAGE_COMPRESS_MAX_EDGE,
} from '@/components/tasks/image-compress.js'

const platform = vi.hoisted(() => ({ current: 'web' }))
const take = vi.hoisted(() => vi.fn())
const toDataURL = vi.hoisted(() => vi.fn(() => 'data:image/jpeg;base64,AAAA'))
const tauri = vi.hoisted(() => ({ invoke: vi.fn() }))

vi.mock('@/services/tauri-invoke', () => ({ tauriInvoke: tauri.invoke }))

vi.mock('@capacitor/core', () => ({
  Capacitor: { getPlatform: () => platform.current },
  registerPlugin: () => ({ take }),
}))

vi.mock('html2canvas-pro', () => ({
  default: vi.fn(async () => ({ width: 100, height: 50, toDataURL })),
}))

import {
  captureContentRegion,
  ScreenshotUnsupportedError,
} from '@/components/tasks/screenshot-capture.js'

const RECT = {
  x: 0,
  y: 0,
  width: 100,
  height: 50,
  top: 0,
  left: 0,
  right: 100,
  bottom: 50,
  toJSON: () => ({}),
} as DOMRect

function mockRect() {
  return vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(RECT)
}

beforeEach(() => {
  vi.clearAllMocks()
  platform.current = 'web'
  tauri.invoke.mockReset()
  ;(globalThis as { isTauri?: boolean }).isTauri = false
})

afterEach(() => {
  vi.restoreAllMocks()
  document.body.innerHTML = ''
})

describe('captureContentRegion', () => {
  it('找不到内容区时报错', async () => {
    await expect(captureContentRegion()).rejects.toThrow('找不到可截图区域')
  })

  it('Android 走原生插件，不加载 web 截图库', async () => {
    platform.current = 'android'
    mockRect()
    document.body.innerHTML = '<div data-capture-region></div>'
    take.mockResolvedValue({
      data: 'AAAA',
      sourceWidth: window.innerWidth,
      sourceHeight: window.innerHeight,
    })
    const { file, preview } = await captureContentRegion()
    expect(take).toHaveBeenCalledOnce()
    expect(preview).toBe('data:image/jpeg;base64,AAAA')
    expect(file.name).toMatch(/^图片标注-\d{14}\.jpg$/)
  })

  it('桌面 Tauri 走原生命令，回原始字节直接构造文件', async () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    mockRect()
    document.body.innerHTML = '<div data-capture-region></div>'
    tauri.invoke.mockResolvedValue(new Uint8Array([1, 2, 3]).buffer)
    const { file, preview } = await captureContentRegion()
    expect(tauri.invoke).toHaveBeenCalledWith('capture_webview', {
      rect: { x: 0, y: 0, w: 100, h: 50 },
      viewportWidth: window.innerWidth,
      maxEdge: IMAGE_COMPRESS_MAX_EDGE,
      quality: 90,
    })
    expect(file.type).toBe('image/jpeg')
    expect(file.name).toMatch(/^图片标注-\d{14}\.jpg$/)
    expect(preview.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(toDataURL).not.toHaveBeenCalled()
  })

  it('原生截图失败回退 html2canvas', async () => {
    ;(globalThis as { isTauri?: boolean }).isTauri = true
    mockRect()
    document.body.innerHTML = '<div data-capture-region></div>'
    tauri.invoke.mockRejectedValue(new Error('原生截图失败'))
    const { preview } = await captureContentRegion()
    expect(preview.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', IMAGE_COMPRESS_JPEG_QUALITY)
  })

  it('web 端用 html2canvas 光栅化，长边上限与质量跟上传共用', async () => {
    mockRect()
    document.body.innerHTML = '<div data-capture-region></div>'
    const { file, preview } = await captureContentRegion()
    expect(preview.startsWith('data:image/jpeg;base64,')).toBe(true)
    expect(file.type).toBe('image/jpeg')
    expect(toDataURL).toHaveBeenCalledWith('image/jpeg', IMAGE_COMPRESS_JPEG_QUALITY)
  })

  it('预览里读不到 iframe 时按不支持处理，不生成空白图', async () => {
    mockRect()
    document.body.innerHTML = '<div data-capture-region><iframe></iframe></div>'
    const frame = document.querySelector('iframe') as HTMLIFrameElement
    Object.defineProperty(frame, 'contentDocument', { value: null, configurable: true })
    await expect(captureContentRegion()).rejects.toBeInstanceOf(ScreenshotUnsupportedError)
    await expect(captureContentRegion()).rejects.toThrow('当前预览暂不支持截图')
  })
})

describe('压缩参数对齐', () => {
  it('截屏 / 标注 / 上传共用 4096 / q0.9', () => {
    expect(IMAGE_COMPRESS_MAX_EDGE).toBe(4096)
    expect(IMAGE_COMPRESS_JPEG_QUALITY).toBe(0.9)
  })

  it('canvasToJpegBlob 默认用上传同款质量', async () => {
    const spy = vi.fn(() => 'data:image/jpeg;base64,AAAA')
    const blob = await canvasToJpegBlob({ toDataURL: spy } as unknown as HTMLCanvasElement)
    expect(spy).toHaveBeenCalledWith('image/jpeg', IMAGE_COMPRESS_JPEG_QUALITY)
    expect(blob?.type).toBe('image/jpeg')
  })

  it('Android 原生插件常量与上传一致（防漂移）', () => {
    const source = readFileSync(
      resolve(
        process.cwd(),
        'android/app/src/main/java/com/beecodeai/app/ScreenshotCapturePlugin.java',
      ),
      'utf8',
    )
    expect(source).toMatch(/MAX_EDGE\s*=\s*4096/)
    expect(source).toMatch(/JPEG_QUALITY\s*=\s*90/)
  })
})
