export type TaskSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  /** 内容创建时间：任务为任务创建时间，事件/附件为各自内容的创建时间。 */
  createdAt: number
  kind: 'task'
  title: string
  /** 任务描述；描述为空时不带该字段。 */
  content?: string
}

/**
 * 事件文档。
 *
 * 每条内容文档都带上所属任务的标题：搜索要求所有词落在同一条文档里，
 * 标题进文档后，「任务名里的词 + 这条内容里的词」才能一起命中。
 */
export type EventSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  kind: 'event'
  title: string
  content: string
}

export type AttachmentSearchDocument = {
  id: string
  taskId: number
  teamId: number
  repoId: number
  createdAt: number
  kind: 'attachment'
  title: string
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
  title: string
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
    title: input.title,
    content: input.content,
  }
}

export function eventSearchDocument(input: {
  id: number
  taskId: number
  teamId: number
  repoId: number
  title: string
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
    title: input.title,
    content,
  }
}
