import { lexer, walkTokens } from 'marked'

export interface ExtractedMentions {
  agentIds: number[]
  // 直接 @ 的用户，按正文首次出现顺序、去重。
  userIds: number[]
  taskIds: number[]
  credentialIds: number[]
  repoIds: number[]
  memoryIds: number[]
  attachmentRefs: string[]
  workfileRefs: string[]
  taskEventRefs: Array<{ taskId: number; eventId: number }>
  unknownMentionUrls: string[]
}

// 已知引用类型共八种：agent、user、task、credential、repo、memory、attachment、workfile

function parseMentionId(id: string): number | undefined {
  if (!/^[1-9]\d*$/.test(id)) return undefined
  const value = Number(id)
  return Number.isSafeInteger(value) ? value : undefined
}

function decodeMentionPath(path: string): string {
  try {
    return decodeURIComponent(path)
  } catch {
    return path
  }
}

function emptyMentions(): {
  agentIds: Set<number>
  userIds: Set<number>
  taskIds: Set<number>
  credentialIds: Set<number>
  repoIds: Set<number>
  memoryIds: Set<number>
  attachmentRefs: Set<string>
  workfileRefs: Set<string>
  taskEventRefs: Array<{ taskId: number; eventId: number }>
  unknownMentionUrls: Set<string>
} {
  return {
    agentIds: new Set(),
    userIds: new Set(),
    taskIds: new Set(),
    credentialIds: new Set(),
    repoIds: new Set(),
    memoryIds: new Set(),
    attachmentRefs: new Set(),
    workfileRefs: new Set(),
    taskEventRefs: [],
    unknownMentionUrls: new Set(),
  }
}

function collectMentions(into: ReturnType<typeof emptyMentions>, content: string): void {
  if (!content) return
  walkTokens(lexer(content), (token) => {
    if (token.type !== 'link' || !token.href) return
    let url: URL
    try {
      url = new URL(token.href)
    } catch {
      return
    }
    if (url.protocol !== 'mention:') return
    const id = decodeMentionPath(url.pathname.slice(1))
    if (!id) return
    const numericId = parseMentionId(id)
    const host = url.hostname
    // 只有链接文字以 @ 开头才算真正的 @；[名称](mention://agent|user/<id>) 是普通引用，不通知/不分配
    const direct = (token.text ?? '').trimStart().startsWith('@')
    if (host === 'agent' && numericId !== undefined) {
      if (direct) into.agentIds.add(numericId)
    } else if (host === 'user' && numericId !== undefined) {
      if (direct) into.userIds.add(numericId)
    } else if (host === 'task' && numericId !== undefined) into.taskIds.add(numericId)
    else if (host === 'credential' && numericId !== undefined) into.credentialIds.add(numericId)
    else if (host === 'repo' && numericId !== undefined) into.repoIds.add(numericId)
    else if (host === 'memory' && numericId !== undefined) into.memoryIds.add(numericId)
    else if (host === 'attachment') into.attachmentRefs.add(id)
    else if (host === 'workfile') into.workfileRefs.add(id)
    else if (host === 'taskevent') {
      // 事件级引用：path = <taskId>/<eventId>，两段都必须是正整数
      const segments = id.split('/')
      const taskId = segments[0] === undefined ? undefined : parseMentionId(segments[0])
      const eventId = segments[1] === undefined ? undefined : parseMentionId(segments[1])
      if (segments.length === 2 && taskId !== undefined && eventId !== undefined)
        into.taskEventRefs.push({ taskId, eventId })
      else into.unknownMentionUrls.add(url.href)
    }
    // 已知类型但 ID 格式非法、或未知类型：都收进 unknown，由消费方决定是否拒绝
    else into.unknownMentionUrls.add(url.href)
  })
}

export function extractMentions(content: string): ExtractedMentions {
  const collected = emptyMentions()
  collectMentions(collected, content)
  return {
    agentIds: [...collected.agentIds],
    userIds: [...collected.userIds],
    taskIds: [...collected.taskIds],
    credentialIds: [...collected.credentialIds],
    repoIds: [...collected.repoIds],
    memoryIds: [...collected.memoryIds],
    attachmentRefs: [...collected.attachmentRefs],
    workfileRefs: [...collected.workfileRefs],
    taskEventRefs: [...collected.taskEventRefs],
    unknownMentionUrls: [...collected.unknownMentionUrls],
  }
}
