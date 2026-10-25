import { FolderOpen, GitBranch } from 'lucide-react'
import type { RepoType } from '@/lib/schemas/repos-api'

export const TYPE_ICON_COLOR: Record<RepoType, string> = {
  git: '#4DB6AC',
  local_path: '#FFB74D',
  empty: '#90A4AE',
}

export function RepoTypeIcon({ type, size = 17 }: { type: RepoType; size?: number }) {
  if (type === 'git') return <GitBranch size={size} />
  return <FolderOpen size={size} />
}
