/**
 * 首帧封面：视频预览打开时把进度定位到第 0 帧内，触发系统绘制首帧。
 *
 * 安卓 WebView 在「未播放、也未拖动进度」时不会绘制视频画面；而 currentTime 本来就是 0 时
 * 直接赋 0 等于没有操作，不会触发绘制。因此定位到一个非 0、但仍落在第 0 帧内的极小值：
 * 第 0 帧区间是 [0, 1/帧率)，0.001 秒即使在 120fps 也仍在其中。
 */
export const COVER_FIRST_FRAME_SECONDS = 0.001

/**
 * 计算封面定位时间。时长非法（0 / NaN / Infinity）时返回 null，调用方跳过定位，不影响播放。
 * 极短视频取时长一半，保证仍落在首帧内且不越界。
 */
export function coverSeekSeconds(duration: number): number | null {
  if (!Number.isFinite(duration) || duration <= 0) return null
  return Math.min(COVER_FIRST_FRAME_SECONDS, duration / 2)
}
