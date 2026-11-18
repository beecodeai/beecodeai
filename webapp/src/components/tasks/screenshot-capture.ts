import { Capacitor, registerPlugin } from '@capacitor/core'
import { tauriInvoke } from '@/services/tauri-invoke'
import { isTauri } from '@/utils/platform'
import { IMAGE_COMPRESS_JPEG_QUALITY, IMAGE_COMPRESS_MAX_EDGE } from './image-compress'

/**
 * 本地原生插件：PixelCopy 截当前窗口（含图片 / iframe / transform 合成层），
 * 并按传进去的 CSS 矩形在原生内存里裁切、缩放、编码成最终 JPEG（base64 回传）。
 * 第三方截图插件用 WebView.draw 软件绘制，实测预览大图会被画成 28×20 的错误尺寸（不是空白）：
 * 图片的 transform 合成层不在软件绘制的 display list 里。
 */
interface ScreenshotCapturePlugin {
  take(options: {
    /** 内容区在 CSS 像素下的矩形（相对视口） */
    rect: { x: number; y: number; w: number; h: number }
    /** 视口 CSS 宽度：原生用「WebView 像素宽 / 它」换算比例，不依赖 devicePixelRatio */
    viewportWidth: number
  }): Promise<{ data: string; sourceWidth: number; sourceHeight: number }>
}

const ScreenshotCapture = registerPlugin<ScreenshotCapturePlugin>('ScreenshotCapture')

/** 只有 Android 有原生截屏插件；iOS 也是 Capacitor 原生，但走 web 光栅化。 */
function isAndroidNative(): boolean {
  return Capacitor.getPlatform() === 'android'
}

/**
 * 内容区在预览里读不到时抛这个：调用方要把它当「已知的不可用」，不要当程序错误吞掉。
 * 典型场景是跨域 / CSP sandbox 的 iframe 预览，光栅化出来只能是一块空白。
 */
export class ScreenshotUnsupportedError extends Error {}

function base64ToBytes(base64: string): Uint8Array<ArrayBuffer> {
  const binary = atob(base64)
  // 显式用 ArrayBuffer 承载：new Uint8Array(length) 的 buffer 类型是 ArrayBufferLike，不能直接当 BlobPart
  const bytes = new Uint8Array(new ArrayBuffer(binary.length))
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

/**
 * 取最后一个有尺寸的 `[data-capture-region]`：
 * 消息列表在前，打开的预览浮层在后（门户追加到 body），后一个才是用户当前看的那块。
 * 新增预览类型时，内容区必须带 data-capture-region，否则会回退截到消息列表。
 */
function findCaptureRegion(): HTMLElement {
  const regions = Array.from(document.querySelectorAll<HTMLElement>('[data-capture-region]'))
  for (let i = regions.length - 1; i >= 0; i -= 1) {
    const candidate = regions[i].getBoundingClientRect()
    if (candidate.width > 0 && candidate.height > 0) return regions[i]
  }
  throw new Error('找不到可截图区域')
}

/**
 * 预览里的网页 / PDF / HTML 附件在 iframe 里；跨域或 CSP sandbox（不透明源）时父页面读不到
 * contentDocument，Web 端只能光栅化出一块空白。这种直接当「不支持」提示，不生成空白图。
 * Android 原生截屏是抓屏，不受此限，不走这里。
 */
function hasUnreadableIframe(region: HTMLElement): boolean {
  for (const frame of Array.from(region.querySelectorAll('iframe'))) {
    try {
      if (frame.contentDocument === null) return true
    } catch {
      return true
    }
  }
  return false
}

/** 长边上限与编码质量和图片上传共用一处常量（image-compress.ts）。 */
function downscaleToMaxEdge(canvas: HTMLCanvasElement): HTMLCanvasElement {
  const maxEdge = Math.max(canvas.width, canvas.height)
  if (maxEdge <= IMAGE_COMPRESS_MAX_EDGE) return canvas
  const ratio = IMAGE_COMPRESS_MAX_EDGE / maxEdge
  const output = document.createElement('canvas')
  output.width = Math.max(1, Math.round(canvas.width * ratio))
  output.height = Math.max(1, Math.round(canvas.height * ratio))
  const context = output.getContext('2d')
  if (!context) return canvas
  context.imageSmoothingEnabled = true
  context.imageSmoothingQuality = 'high'
  context.drawImage(canvas, 0, 0, output.width, output.height)
  return output
}

async function captureWithNativePlugin(region: HTMLElement): Promise<string> {
  const rect = region.getBoundingClientRect()
  const shot = await ScreenshotCapture.take({
    rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
    viewportWidth: window.innerWidth,
  })
  const expected = Math.round(window.innerWidth * window.devicePixelRatio)
  // 容差 4px：实测这台机器 innerWidth 406 × dpr 3 = 1218，而窗口实际 1220
  // （Android 密度取整差），1px 容差会每张都误报。裁切比例由原生自己算，这行只是断言。
  if (Math.abs(shot.sourceWidth - expected) > 4) {
    // 只是断言：裁切比例由原生用自家 WebView 宽度算，不受这里影响。
    // 真出现差异说明 WebView 宽和视口宽/dpr 对不上（分屏、缩放等），留一行便于事后对账
    console.warn('[图片标注] 截图像素宽与视口不一致', {
      sourceWidth: shot.sourceWidth,
      innerWidth: window.innerWidth,
      dpr: window.devicePixelRatio,
    })
  }
  return `data:image/jpeg;base64,${shot.data}`
}

/**
 * 桌面端：Tauri 命令在原生侧一次完成裁切 / 缩放 / JPEG，回原始字节（ArrayBuffer）。
 * 与 Android 插件返回的 data URL 同形，后面的 file / preview 处理不分叉。
 */
async function captureWithTauri(region: HTMLElement): Promise<ArrayBuffer> {
  const rect = region.getBoundingClientRect()
  return await tauriInvoke<ArrayBuffer>('capture_webview', {
    rect: { x: rect.left, y: rect.top, w: rect.width, h: rect.height },
    viewportWidth: window.innerWidth,
    maxEdge: IMAGE_COMPRESS_MAX_EDGE,
    quality: Math.round(IMAGE_COMPRESS_JPEG_QUALITY * 100),
  })
}

/**
 * 截图文件名用本地时间：toISOString() 是 UTC，会比本地慢 8 小时，标题/预览/Agent 读到的 alt
 * 都会跟着错，看起来像上午拍的。逐段拼，别用 toLocale*（格式随环境变）。
 */
function screenshotFileName(): string {
  const now = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`
  return `图片标注-${stamp}.jpg`
}

function dataUrlToFile(dataUrl: string, name: string): File {
  const base64 = dataUrl.slice(dataUrl.indexOf(',') + 1)
  return new File([base64ToBytes(base64)], name, { type: 'image/jpeg' })
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result as string)
    reader.onerror = () => reject(reader.error ?? new Error('读取截图失败'))
    reader.readAsDataURL(blob)
  })
}

async function captureWithDom(region: HTMLElement): Promise<string> {
  if (hasUnreadableIframe(region)) {
    throw new ScreenshotUnsupportedError('当前预览暂不支持截图')
  }
  // 动态 import：截图库只在真正截图时加载，不进首屏；Android 原生路径也不会加载它。
  const { default: html2canvas } = await import('html2canvas-pro')
  const canvas = await html2canvas(region, {
    // 允许跨域图片（桌面壳里 Server 与页面不同源，Server 已对壳 Origin 放行 CORS）；
    // 加载不到的图片会被跳过，不拖垮整张截图。
    useCORS: true,
    backgroundColor: '#ffffff',
    logging: false,
    // 按设备像素截：和 Android 原生的「WebView 像素宽」口径一致，不做额外放大。
    scale: window.devicePixelRatio,
  })
  return downscaleToMaxEdge(canvas).toDataURL('image/jpeg', IMAGE_COMPRESS_JPEG_QUALITY)
}

/**
 * 截取内容区（data-capture-region），裁掉标题栏，长边压到 IMAGE_COMPRESS_MAX_EDGE、
 * 编码 JPEG IMAGE_COMPRESS_JPEG_QUALITY。Android 走原生 PixelCopy，其余端走 DOM 光栅化。
 *
 * 同时回文件和预览 data URL：同一张图只需要过桥一次，
 * 调用方不用再读一遍（截图要比粘贴图片更早出图，因为它后面紧跟着标注页）。
 */
export async function captureContentRegion(): Promise<{ file: File; preview: string }> {
  const region = findCaptureRegion()
  const name = screenshotFileName()

  // 桌面壳：像素来自 WebView 原生截图（原生一次完成裁切 / 缩放 / JPEG）。
  // 只有原生失败才回退光栅化；回退后跨域 iframe 仍是「不支持」。
  if (isTauri()) {
    try {
      const bytes = await captureWithTauri(region)
      const blob = new Blob([bytes], { type: 'image/jpeg' })
      return {
        file: new File([blob], name, { type: 'image/jpeg' }),
        preview: await blobToDataUrl(blob),
      }
    } catch (err) {
      console.error('[图片标注] 原生截图失败，回退 html2canvas', err)
    }
  }

  const dataUrl = isAndroidNative()
    ? await captureWithNativePlugin(region)
    : await captureWithDom(region)
  return { file: dataUrlToFile(dataUrl, name), preview: dataUrl }
}
