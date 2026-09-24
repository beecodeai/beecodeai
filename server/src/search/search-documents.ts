export type TaskSearchDocument = {
  id: string
  taskId: number
  repoId: number
  createdAt: number
  kind: 'task'
  title: string
  content?: string
}

export type EventSearchDocument = {
  id: string
  taskId: number
  repoId: number
  createdAt: number
  kind: 'event'
  content: string
}

export type SearchDocument = TaskSearchDocument | EventSearchDocument

export function taskSearchDocument(input: {
  id: number
  repoId: number
  title: string
  description: string
  createdAt: number
}): TaskSearchDocument {
  const content = input.description.trim()
  return {
    id: `task_${input.id}`,
    taskId: input.id,
    repoId: input.repoId,
    createdAt: input.createdAt,
    kind: 'task',
    title: input.title,
    ...(content ? { content } : {}),
  }
}

export function eventSearchDocument(input: {
  id: number
  taskId: number
  repoId: number
  content: string | null
  createdAt: number
  /** 事件类型；child_event 内嵌被引用子任务标题/阶段，索引阶段直接排除。 */
  type?: string
}): EventSearchDocument | null {
  // child_event 落在父任务文档里（repoId=父库），不能用 repoId 过滤掉，
  // 只能索引阶段排除；读侧 getEvents/WS 另做脱敏。
  if (input.type === 'child_event') return null
  const content = input.content?.trim() ?? ''
  if (!content) return null
  return {
    id: `event_${input.id}`,
    taskId: input.taskId,
    repoId: input.repoId,
    createdAt: input.createdAt,
    kind: 'event',
    content,
  }
}
