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

/** 把缩放倍数限制在「适应窗口（1 倍）～ 上限」之间（大图上限是原图 1:1，小图是 4 倍）。 */
export function clampImageScale(scale: number, maxScale: number): number {
  if (!Number.isFinite(scale)) return 1
  return Math.min(Math.max(1, maxScale), Math.max(1, scale))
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
 */
export function wheelZoomFactor(deltaY: number, deltaMode = 0): number {
  const unit = deltaMode === 1 ? 33 : deltaMode === 2 ? 800 : 1
  const raw = deltaY * unit
  if (!Number.isFinite(raw) || raw === 0) return 1
  const delta = Math.max(-120, Math.min(120, raw))
  return Math.exp(-delta * 0.0018)
}

/**
 * 双击 / 双击触摸的目标倍数：适应窗口 ↔ 原图 1:1。
 * 小图适应窗口就是 100%（nativeScale≈1）时退到 2 倍，保证双击有反应；再双击回。
 */
export function nextDoubleClickScale(scale: number, nativeScale: number, maxScale: number): number {
  if (scale > 1.01) return 1
  return nativeScale > 1.001 ? nativeScale : Math.min(2, maxScale)
}
