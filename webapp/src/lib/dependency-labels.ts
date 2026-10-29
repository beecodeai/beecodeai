import type { SystemDependencyInfo } from '@/lib/schemas/computer-capabilities'

export const DEPENDENCY_LABELS = {
  'git-for-windows': {
    name: 'Git for Windows',
    description: '拉取代码、执行命令需要它',
  },
} as const satisfies Record<SystemDependencyInfo['id'], { name: string; description: string }>

export function getDependencyLabel(id: SystemDependencyInfo['id']): string {
  return DEPENDENCY_LABELS[id].name
}
