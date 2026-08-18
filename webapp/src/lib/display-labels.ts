export function formatTaskReference(taskId: number, repoName: string | null | undefined): string {
  const normalizedRepoName = repoName?.trim()
  return `${normalizedRepoName || '未知代码库'}#${taskId}`
}

export function getDisplayName(name: string | null | undefined, missingLabel: string): string {
  const normalizedName = name?.trim()
  return normalizedName || missingLabel
}
