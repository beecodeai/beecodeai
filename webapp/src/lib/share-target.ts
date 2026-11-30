/**
 * 分享到任务：选择任务的本地过滤与文件分流。
 *
 * 规则（提案 §3.4）：归一化后按空白拆词、词间 AND；每个词子串命中标题 / 代码库名 /
 * 团队名 / 编号之一；纯数字再按编号前缀匹配。排序保持调用方给的时间倒序。
 */
export interface ShareTargetTask {
  id: number
  title: string
  repoName: string | null
  teamName: string | null
}

const NUMERIC = /^#?(\d+)$/

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

function matchTerm(task: ShareTargetTask, term: string): boolean {
  const numeric = NUMERIC.exec(term)
  if (numeric && String(task.id).startsWith(numeric[1])) return true
  return (
    normalize(task.title).includes(term) ||
    normalize(task.repoName ?? '').includes(term) ||
    normalize(task.teamName ?? '').includes(term) ||
    `#${task.id}`.includes(term) ||
    String(task.id).includes(term)
  )
}

/** 空查询返回原列表（已按最近活动排序），调用方不用再判断。 */
export function filterShareTargetTasks<T extends ShareTargetTask>(
  tasks: readonly T[],
  query: string,
): T[] {
  const terms = normalize(query).split(/\s+/).filter(Boolean)
  if (terms.length === 0) return [...tasks]
  return tasks.filter((task) => terms.every((term) => matchTerm(task, term)))
}

/** 按现有产品口径分流：≤10 MiB 走长期附件，>10 MiB 走任务电脑工作区。 */
export function splitShareFiles<T extends { size: number }>(
  files: readonly T[],
  maxAttachmentBytes: number,
): { attachments: T[]; large: T[] } {
  const attachments: T[] = []
  const large: T[] = []
  for (const file of files) {
    if (file.size <= maxAttachmentBytes) attachments.push(file)
    else large.push(file)
  }
  return { attachments, large }
}
