import { create } from 'zustand'

/** 操作 Sheet 支持的动作集合。 */
export type ActionSheetAction =
  | 'preview'
  | 'download'
  | 'open-in-browser'
  | 'copy-link'
  | 'copy-reference'
  | 'copy-email'
  | 'copy-phone'

/** 文件操作 Sheet 的动作：下载类 = 下载 + 复制；可预览类 = 预览 + 下载 + 复制。 */
export function fileActionSheetActions(options: { preview?: boolean } = {}): ActionSheetAction[] {
  return options.preview
    ? ['preview', 'download', 'copy-link', 'copy-reference']
    : ['download', 'copy-link', 'copy-reference']
}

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
  /** Markdown 锚文本，用作 Sheet 标题；为空时回退「链接」。 */
  label?: string
  /** 该链接的下载文件名；传了即代表它可下载，Sheet 会给出「下载」动作。 */
  filename?: string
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
