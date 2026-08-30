import { lexer, walkTokens } from 'marked'

export interface ExtractedMentions {
  agentIds: number[]
  taskIds: number[]
  credentialIds: number[]
  repoIds: number[]
  memoryIds: number[]
  attachmentRefs: string[]
  workfileRefs: string[]
  unknownMentionUrls: string[]
}

export const KNOWN_MENTION_HOSTS = [
  'agent',
  'task',
  'credential',
  'repo',
  'memory',
  'attachment',
  'workfile',
] as const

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
  taskIds: Set<number>
  credentialIds: Set<number>
  repoIds: Set<number>
  memoryIds: Set<number>
  attachmentRefs: Set<string>
  workfileRefs: Set<string>
  unknownMentionUrls: Set<string>
} {
  return {
    agentIds: new Set(),
    taskIds: new Set(),
    credentialIds: new Set(),
    repoIds: new Set(),
    memoryIds: new Set(),
    attachmentRefs: new Set(),
    workfileRefs: new Set(),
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
    if (host === 'agent' && numericId !== undefined) into.agentIds.add(numericId)
    else if (host === 'task' && numericId !== undefined) into.taskIds.add(numericId)
    else if (host === 'credential' && numericId !== undefined) into.credentialIds.add(numericId)
    else if (host === 'repo' && numericId !== undefined) into.repoIds.add(numericId)
    else if (host === 'memory' && numericId !== undefined) into.memoryIds.add(numericId)
    else if (host === 'attachment') into.attachmentRefs.add(id)
    else if (host === 'workfile') into.workfileRefs.add(id)
    else if (!KNOWN_MENTION_HOSTS.includes(host as (typeof KNOWN_MENTION_HOSTS)[number]))
      into.unknownMentionUrls.add(url.href)
  })
}

export function extractMentions(content: string): ExtractedMentions {
  const collected = emptyMentions()
  collectMentions(collected, content)
  return {
    agentIds: [...collected.agentIds],
    taskIds: [...collected.taskIds],
    credentialIds: [...collected.credentialIds],
    repoIds: [...collected.repoIds],
    memoryIds: [...collected.memoryIds],
    attachmentRefs: [...collected.attachmentRefs],
    workfileRefs: [...collected.workfileRefs],
    unknownMentionUrls: [...collected.unknownMentionUrls],
  }
}
