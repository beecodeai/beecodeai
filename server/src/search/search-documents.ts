export type TaskSearchDocument = {
  id: string
  taskId: number
  repoId: number
  kind: 'task'
  title: string
  content?: string
}

export type EventSearchDocument = {
  id: string
  taskId: number
  repoId: number
  kind: 'event'
  content: string
}

export type SearchDocument = TaskSearchDocument | EventSearchDocument

export function taskSearchDocument(input: {
  id: number
  repoId: number
  title: string
  description: string
}): TaskSearchDocument {
  const content = input.description.trim()
  return {
    id: `task_${input.id}`,
    taskId: input.id,
    repoId: input.repoId,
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
}): EventSearchDocument | null {
  const content = input.content?.trim() ?? ''
  if (!content) return null
  return {
    id: `event_${input.id}`,
    taskId: input.taskId,
    repoId: input.repoId,
    kind: 'event',
    content,
  }
}
