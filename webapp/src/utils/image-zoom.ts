/**
 * 图片预览 / 标注页的最大缩放：按原图分辨率算，封顶在原图 1:1。
 *
 * 手机上的整页截图（例如 1440×7480 的落地页）按高度适配后只有 108×560 显示尺寸，
 * 写死 4 倍时正文 14px 的字只剩约 4px，看不清。放大到「原图 1 像素 = 1 CSS 像素」
 * 就能看清；再往上只是把像素拉大，不会多出细节。
 *
 * 小图仍保留 4 倍下限：图标、流程图、手机截图放大 4 倍仍然有用，不能让它们变差。
 */

/** 最大缩放的下限（相对适配后的显示尺寸）。 */
export const IMAGE_SCALE_FLOOR = 4

/**
 * @param naturalWidth 原图宽度（像素）
 * @param displayedWidth 当前适配后的显示宽度（CSS 像素）
 * @returns 最大缩放倍数；尺寸还没量出来时退回 4 倍
 */
export function imageMaxScale(naturalWidth: number, displayedWidth: number): number {
  if (!(naturalWidth > 0) || !(displayedWidth > 0)) return IMAGE_SCALE_FLOOR
  return Math.max(IMAGE_SCALE_FLOOR, naturalWidth / displayedWidth)
}

/** 工具栏 − / + 按钮每档的缩放倍率。 */
export const IMAGE_ZOOM_BUTTON_STEP = 1.25

/**
 * 鼠标滚轮一格的缩放系数：deltaY = 100 时约 ×1.2。
 *
 * 形参说明见 wheelZoomFactor。
 */
export const IMAGE_WHEEL_ZOOM_COEF = 0.0018

/**
 * 触控板捏合的缩放系数（比鼠标滚轮大一个数量级）。
 *
 * 触控板捏合的 deltaY 是像素级小步长（macOS 上常见 0.1～10），和鼠标滚轮整格 100
 * 不是同一量级；用滚轮系数时「一次完整捏合还不到一格滚轮」，手感就是没动。×10 与
 * d3-zoom 对 ctrlKey 的处理（ctrlKey ? ×10 : ×1）一致。
 */
export const IMAGE_PINCH_ZOOM_COEF = 0.018

/** 单次事件最多按 120 单位算，避免一次大滚动直接冲到上限。 */
const WHEEL_DELTA_LIMIT = 120

/**
 * 鼠标滚轮是「整格」跳，触控板 / 精密鼠标是像素级小步长。
 *
 * 有刻度的滚轮：Windows / Linux 的 deltaY = 100（部分 53）、Firefox 行模式 deltaMode = 1；
 * 像素级：macOS 的触控板与精密鼠标都是 deltaMode = 0 的小步长。阈值 50 落在两者的空档里。
 */
export function isWheelNotch(deltaY: number, deltaMode = 0): boolean {
  return deltaMode !== 0 || Math.abs(deltaY) >= 50
}

/**
 * 缩放时该用哪档系数：整格（鼠标滚轮）用滚轮系数，像素级（触控板捏合 / ⌘+滚轮）用捏合系数。
 *
 * 不按「设备」判断——滚动事件里没有设备信息（WheelEvent 没有 pointerType，WebKit 的
 * hasPreciseScrollingDeltas 也不进 DOM），只能按事件形态分。
 */
export function wheelZoomCoef(deltaY: number, deltaMode = 0): number {
  return isWheelNotch(deltaY, deltaMode) ? IMAGE_WHEEL_ZOOM_COEF : IMAGE_PINCH_ZOOM_COEF
}

/** 把缩放倍数限制在「适应窗口（1 倍）～ 上限」之间（大图上限是原图 1:1，小图是 4 倍）。 */
export function clampImageScale(scale: number, maxScale: number): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(Math.max(1, maxScale), Math.max(1, scale))
}

/**
 * 标注页的平移范围：图片边缘可以拖到视口中线，但中线始终留在图内。
 *
 * displayedLength 是内容在当前缩放下的显示长度（已经乘过 transform.scale）。
 * 上限 = 它的一半：适应窗口时是图片自身尺寸的一半；放大后按放大后的尺寸算。
 * 不设固定像素：小图不会被推飞，大图也能把边拖到中间。
 *
 * 不能改成「无边界」：标注页没有边界时，手指一甩就把图推出可视区，
 * 下一个手势从越界位置继续，看起来就是跳位。中线覆盖保证任何时刻都看得见图。
 * 预览页不用这个函数：它是看图器，平移仍钳在图片边界内。
 */
export function clampImageOffset(offset: number, displayedLength: number): number {
  const limit = Math.max(0, displayedLength) / 2
  return Math.min(limit, Math.max(-limit, offset))
}

/**
 * 当前比例相对原图的百分比。
 *
 * nativeScale = 原图宽度 / 适配后的显示宽度（100% 表示原图 1:1）。
 * 整页长图适应窗口时约 8%，小图（适配即 1:1）适应窗口就是 100%，最大到 400%。
 */
export function imageZoomPercent(scale: number, nativeScale: number): number {
  if (!(nativeScale > 0)) return 100
  return Math.max(1, Math.round((scale / nativeScale) * 100))
}

export interface ImageZoomPoint {
  x: number
  y: number
}

export interface ImageZoomTransform {
  scale: number
  x: number
  y: number
}

/**
 * 以 point 为中心从 current 缩放到 nextScale，返回新的平移。
 *
 * 坐标约定：内容点 p 映射到 p * scale + (x, y)。
 * 预览以内容左上角为原点；标注页以内容中心为原点（x/y 是相对中心的平移）。
 * 边界（内容不能拖离可视区）由调用方按各自的容器尺寸钳制。
 */
export function zoomTransformAtPoint(
  current: ImageZoomTransform,
  point: ImageZoomPoint,
  nextScale: number,
): ImageZoomTransform {
  const ratio = nextScale / current.scale
  return {
    scale: nextScale,
    x: point.x - (point.x - current.x) * ratio,
    y: point.y - (point.y - current.y) * ratio,
  }
}

/**
 * 把 wheel 事件归一成一个缩放倍率。
 *
 * 触控板一次滑动会产生几十个像素级 wheel 事件，必须按 deltaY 累计；鼠标一格
 * deltaY≈100 时倍率约 ×1.2。deltaMode：0=像素、1=行、2=页；单次夹到 ±120，
 * 避免一次大滚动直接冲到上限。
 *
 * coef 由调用方按事件形态给（见 wheelZoomCoef）：鼠标滚轮用 IMAGE_WHEEL_ZOOM_COEF，
 * 触控板捏合 / ⌘+滚轮用 IMAGE_PINCH_ZOOM_COEF。
 */
export function wheelZoomFactor(
  deltaY: number,
  deltaMode = 0,
  coef = IMAGE_WHEEL_ZOOM_COEF,
): number {
  const unit = deltaMode === 1 ? 33 : deltaMode === 2 ? 800 : 1
  const raw = deltaY * unit
  if (!Number.isFinite(raw) || raw === 0) return 1
  const delta = Math.max(-WHEEL_DELTA_LIMIT, Math.min(WHEEL_DELTA_LIMIT, raw))
  return Math.exp(-delta * coef)
}

/**
 * 双击 / 双击触摸的目标倍数：适应窗口 ↔ 原图 1:1。
 * 小图适应窗口就是 100%（nativeScale≈1）时退到 2 倍，保证双击有反应；再双击回。
 */
export function nextDoubleClickScale(scale: number, nativeScale: number, maxScale: number): number {
  if (scale > 1.01) return 1
  return nativeScale > 1.001 ? nativeScale : Math.min(2, maxScale)
}

/**
 * WebKit 专有的触控板捏合事件（Safari 与 macOS 桌面客户端）。
 *
 * 只在多指触控的捏合时出现，鼠标永远触发不了；Chromium 用 ctrl+wheel 当捏合的替身。
 * 事件里的 scale 是「相对手势开始的倍数」，所以缩放目标 = 手势起始倍数 × scale。
 */
export interface WebKitGestureEvent extends Event {
  readonly scale: number
  readonly clientX: number
  readonly clientY: number
}

declare global {
  interface HTMLElementEventMap {
    gesturestart: WebKitGestureEvent
    gesturechange: WebKitGestureEvent
    gestureend: WebKitGestureEvent
  }
}
