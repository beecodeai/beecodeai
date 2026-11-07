/**
 * 浏览器下限：构建目标与「不支持」提示页共用这一处。
 *
 * 这个常量只直接驱动构建：MODERN_TARGETS 交给 @vitejs/plugin-legacy 的 modernTargets，
 * 语法降级与 core-js polyfill 都由它派生。
 *
 * 运行时的提示页判定不在这个文件里，而在 webapp/index.html 的内联样式：
 * 一条 @supports (aspect-ratio: 1) —— 默认显示「系统组件版本太低」，命中才显示应用
 * （fail-closed，无 JS）。aspect-ratio 恰好在 Chromium 88 / Safari 15 落地，与我们声明的
 * 下限同点，其余依赖（flex gap 84/14.1、:where 88/14、可选链 80/13.1）都在这条线之前，
 * 所以「支持它」等价于「达到下限」。
 *
 * 也就是说：改这里的数字不会自动改提示页，index.html 里那条查询要一起改
 * （以及同步它上面的注释）。两处必须成对维护。
 */
export const BROWSER_FLOOR = {
  /** Chrome / Android System WebView / Edge / Opera 等 Chromium 系主版本 */
  chromium: 88,
  /** Safari / WKWebView 主版本（iOS 15 起） */
  safari: 15,
} as const

/** plugin-legacy 的 modernTargets：由 BROWSER_FLOOR 派生，避免两处各写一份。 */
export const MODERN_TARGETS = [
  'chrome >= ' + BROWSER_FLOOR.chromium,
  'safari >= ' + BROWSER_FLOOR.safari,
]
