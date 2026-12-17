/**
 * 应用内链接的右键菜单与动作分流。
 *
 * 桌面端（Tauri）链接右键改为应用内中文操作面板，阻止原生菜单的「Open Link」直接导航主 WebView；
 * 左键点击、iframe 导航与 Web/移动端右键行为都不受影响。
 */
import type { MouseEvent as ReactMouseEvent } from 'react'
import {
  type ActionSheetAction,
  type ActionSheetTarget,
  useActionSheetStore,
} from '@/components/attachment-preview/action-sheet-store'
import { needsDownload } from './open-link'
import { isTauri } from './platform'

/**
 * 普通外链按协议给出 Sheet 动作。
 *
 * 指向下载类文件的地址（APK / 安装包 / 压缩包等，判据与附件下载同一份扩展名清单）
 * 给「下载」：这类文件在任何 WebView/浏览器里都渲染不了，留在 iframe 只会是空白。
 */
export function linkActions(href: string): ActionSheetAction[] {
  if (/^mailto:/i.test(href)) return ['copy-email']
  if (/^tel:/i.test(href)) return ['copy-phone']
  if (needsDownload(href)) return ['download', 'copy-link']
  return ['copy-link', 'open-in-browser']
}

/** 普通外链的操作面板目标；锚文本作为标题，链接动作统一走 linkActions。 */
export function linkActionTarget(
  href: string,
  label?: string,
): Extract<ActionSheetTarget, { kind: 'link' }> {
  return { kind: 'link', href, label, actions: linkActions(href) }
}

/** 桌面端拦截链接右键原生菜单，改为应用内操作面板；Web/移动端保持原生行为。 */
export function openLinkContextMenu(
  event: ReactMouseEvent<HTMLElement>,
  target: ActionSheetTarget,
): void {
  if (!isTauri()) return
  event.preventDefault()
  // Radix Dialog（如 PR 详情弹层）的焦点陷阱会把焦点从贴在触发元素上的 Popover 拉回，
  // Popover 随即因 focusOutside 自动关闭，表现为右键无面板；弹层内的链接改走 ActionSheet
  // 的桌面居中对话框（嵌套 Dialog），避免焦点冲突。
  const anchor = event.currentTarget.closest('[role="dialog"]') ? null : event.currentTarget
  useActionSheetStore.getState().request(target, anchor)
}
