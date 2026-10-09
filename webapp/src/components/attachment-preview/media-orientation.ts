/**
 * 视频是否为横向（宽 > 高）。
 *
 * 只有横向视频在应用内全屏时才旋转 90°；竖向与方形视频保持竖屏，
 * 转过去不会变大反而不自然。宽或高为 0（元数据未就绪）时返回 false。
 */
export function isLandscapeVideo(width: number, height: number): boolean {
  return width > 0 && height > 0 && width > height
}
