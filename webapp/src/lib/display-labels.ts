export function formatTaskReference(taskId: number, repoName: string | null | undefined): string {
  const normalizedRepoName = repoName?.trim()
  return `${normalizedRepoName || '未知代码库'}#${taskId}`
}

/** 任务卡/详情/引用统一的代码库展示：真实任务必有库；空白/加载态回退「未知代码库」。 */
export function taskRepoLabel(
  task: { repoId: number | null },
  repoName: string | null | undefined,
): string {
  if (task.repoId === null) return '未知代码库'
  return repoName?.trim() || '未知代码库'
}

export function formatTaskReferenceFor(
  task: { id: number; repoId: number | null },
  repoName: string | null | undefined,
): string {
  return `${taskRepoLabel(task, repoName)}#${task.id}`
}
