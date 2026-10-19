/**
 * 平台检测工具函数
 *
 * 用于区分 Capacitor 原生环境和纯 Web 浏览器环境。
 * Capacitor 在原生 WebView 中运行时会注入 `Capacitor` 全局对象。
 */

/**
 * 检测当前是否在 Capacitor 原生环境中运行
 *
 * @returns true 表示在 Capacitor 原生 APP 中运行，false 表示在纯 Web 浏览器中
 */
export function isCapacitor(): boolean {
  if (typeof window === 'undefined') return false
  const capacitor = (window as { Capacitor?: { isNativePlatform?: () => boolean } }).Capacitor
  return capacitor?.isNativePlatform?.() === true
}

/**
 * 检测当前是否在 Tauri 桌面 WebView 中运行。
 *
 * 官方语义：@tauri-apps/api/core 的 isTauri() 即 (globalThis).isTauri === true。
 * 不用 window.__TAURI_INTERNALS__ 猜测，保持与官方一致。
 */
export function isTauri(): boolean {
  if (typeof globalThis === 'undefined') return false
  return (globalThis as { isTauri?: boolean }).isTauri === true
}
