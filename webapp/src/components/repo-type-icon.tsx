import { FolderOpen, GitBranch } from 'lucide-react'
import { isGitLike, type RepoType } from '@/lib/schemas/repos-api'

export const TYPE_ICON_COLOR: Record<RepoType, string> = {
  git: '#4DB6AC',
  builtin_gitea: '#7986CB',
  local_path: '#FFB74D',
  empty: '#90A4AE',
}

export function RepoTypeIcon({ type, size = 17 }: { type: RepoType; size?: number }) {
  if (isGitLike(type)) return <GitBranch size={size} />
  return <FolderOpen size={size} />
}
