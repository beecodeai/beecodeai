import { create } from 'zustand'

/** 操作 Sheet 支持的动作集合。 */
export type ActionSheetAction =
  | 'preview'
  | 'download'
  | 'open-in-browser'
  | 'copy-link'
  | 'copy-email'
  | 'copy-phone'

export interface FileActionSheetTarget {
  kind: 'file'
  attachmentSrc: string
  filename: string
  typeFilename: string
  actions: ActionSheetAction[]
}

export interface LinkActionSheetTarget {
  kind: 'link'
  href: string
  actions: ActionSheetAction[]
}

export type ActionSheetTarget = FileActionSheetTarget | LinkActionSheetTarget

interface ActionSheetState {
  target: ActionSheetTarget | null
  request: (target: ActionSheetTarget) => void
  close: () => void
}

/** App 级单例：所有 Markdown 链接 / 文件的点击分流都汇到这里，APP 与 Web 共用。 */
export const useActionSheetStore = create<ActionSheetState>((set) => ({
  target: null,
  request: (target) => set({ target }),
  close: () => set({ target: null }),
}))

/** 只读 Markdown 里所有链接统一走「复制链接」形态。 */
export function requestReadonlyLinkSheet(href: string): void {
  useActionSheetStore.getState().request({ kind: 'link', href, actions: ['copy-link'] })
}
