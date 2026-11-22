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

/**
 * 是否 macOS：浏览器与桌面壳都成立。
 *
 * 用来决定滚轮语义——macOS 的惯例是「两指滚动 = 平移」（预览 / Figma / Sketch），
 * 其他平台是「滚轮 = 缩放」（Windows 照片）。滚动事件里没有设备信息（触控板与
 * 精密鼠标都是像素级小步长，WebKit 的 hasPreciseScrollingDeltas 也不进 DOM），
 * 所以按平台分，保证同一台机器上行为一致。
 *
 * 不用 navigator.userAgentData（Safari 没有）；navigator.platform 在 Safari、
 * Chrome、WKWebView 上都返回 MacIntel，UA 兜底覆盖被改写的场景。
 */
export function isMacos(): boolean {
  if (typeof navigator === 'undefined') return false
  if (/^Mac/.test(navigator.platform ?? '')) return true
  return /Macintosh|Mac OS X/.test(navigator.userAgent)
}

/**
 * 是否 macOS 桌面壳。客户端更新只对 Windows 正式包开放；
 * macOS 的 WKWebView UA 固定带 Macintosh，用来在壳内区分系统。
 */
export function isMacosTauri(): boolean {
  if (!isTauri() || typeof navigator === 'undefined') return false
  return navigator.userAgent.includes('Macintosh')
}

/**
 * 主指针是否为触摸（手机 / 平板）。
 *
 * 触摸设备聚焦文本输入会弹出软键盘，鼠标 / 触控板不会。
 * 用于「非输入场景」是否回焦输入框：手机上回焦只会多弹一次键盘。
 * 环境不支持 matchMedia（如单测 jsdom）时按桌面处理。
 */
export function isTouchPrimary(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  return window.matchMedia('(pointer: coarse)').matches
}
