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
