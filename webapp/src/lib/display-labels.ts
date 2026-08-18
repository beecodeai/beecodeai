export function formatTaskReference(taskId: number, repoName: string | null | undefined): string {
  const normalizedRepoName = repoName?.trim()
  return `${normalizedRepoName || '未知代码库'}#${taskId}`
}
