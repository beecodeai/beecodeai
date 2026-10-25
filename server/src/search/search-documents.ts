export type TaskSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  kind: 'task'
  title: string
  content?: string
}

export type EventSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  kind: 'event'
  content: string
}

export type AttachmentSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  kind: 'attachment'
  content: string
}

export type SearchDocument = TaskSearchDocument | EventSearchDocument | AttachmentSearchDocument

export function taskSearchDocument(input: {
  id: number
  teamId: number
  repoId: number
  title: string
  description: string
  createdAt: number
}): TaskSearchDocument {
  const content = input.description.trim()
  return {
    id: `task_${input.id}`,
    taskId: input.id,
    teamId: input.teamId,
    repoId: input.repoId,
    createdAt: input.createdAt,
    kind: 'task',
    title: input.title,
    ...(content ? { content } : {}),
  }
}

export function attachmentSearchDocument(input: {
  id: number
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  content: string
}): AttachmentSearchDocument {
  return {
    id: `attachment_${input.id}`,
    taskId: input.taskId,
    teamId: input.teamId,
    repoId: input.repoId,
    createdAt: input.createdAt,
    kind: 'attachment',
    content: input.content,
  }
}

export function eventSearchDocument(input: {
  id: number
  taskId: number
  teamId: number
  repoId: number
  content: string | null
  createdAt: number
}): EventSearchDocument | null {
  const content = input.content?.trim() ?? ''
  if (!content) return null
  return {
    id: `event_${input.id}`,
    taskId: input.taskId,
    teamId: input.teamId,
    repoId: input.repoId,
    createdAt: input.createdAt,
    kind: 'event',
    content,
  }
}
