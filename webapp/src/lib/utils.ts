import { type ClassValue, clsx } from 'clsx'
import { extendTailwindMerge } from 'tailwind-merge'

// text-scroll 是项目自定义工具类；tailwind-merge 默认把 text-* 当颜色，
// 和 text-foreground 等颜色类同时出现时会被删掉（任务 44905）。
const twMerge = extendTailwindMerge({
  extend: {
    // tailwind-merge 2.x 的类型只列内置 class group；自定义组运行时有效，这里收窄类型。
    classGroups: {
      'text-scroll': ['text-scroll'],
    } as Record<string, string[]>,
  },
})

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs))
}
