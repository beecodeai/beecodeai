import { lexer, walkTokens } from 'marked'
export type MentionKind = 'agent' | 'user' | 'task' | 'credential' | 'repo'
export interface MentionLink {
  kind: MentionKind
  id: string
  query: [string, string][]
}
export interface ExtractedMentions {
  agentIds: number[]
  userIds: number[]
  task_ids: number[]
  credentialIds: number[]
  repoIds: number[]
}

function numericId(id: string): number | undefined {
  if (!/^[1-9]\d*$/.test(id)) return undefined
  const value = Number(id)
  return Number.isSafeInteger(value) ? value : undefined
}

export function extractMentions(content: string): ExtractedMentions {
  const result: ExtractedMentions = {
    agentIds: [],
    userIds: [],
    task_ids: [],
    credentialIds: [],
    repoIds: [],
  }
  if (!content) return result
  const agentIds = new Set<number>(),
    userIds = new Set<number>(),
    taskIds = new Set<number>(),
    credentialIds = new Set<number>(),
    repoIds = new Set<number>()
  for (const mention of extractMentionLinks(content)) {
    const id = numericId(mention.id)
    if (id === undefined) continue
    if (mention.kind === 'agent') agentIds.add(id)
    if (mention.kind === 'user') userIds.add(id)
    if (mention.kind === 'task') taskIds.add(id)
    if (mention.kind === 'credential') credentialIds.add(id)
    if (mention.kind === 'repo') repoIds.add(id)
  }
  return {
    agentIds: [...agentIds],
    userIds: [...userIds],
    task_ids: [...taskIds],
    credentialIds: [...credentialIds],
    repoIds: [...repoIds],
  }
}

export function extractMentionLinks(content: string): MentionLink[] {
  if (!content) return []
  const mentions: MentionLink[] = []
  walkTokens(lexer(content), (token) => {
    if (token.type !== 'link' || !token.href) return
    const parsed = parseMentionUrl(token.href)
    // 只有链接文字以 @ 开头才算真正的 @；[名称](mention://agent/<id>) 是普通引用，不分配/不通知
    if (
      parsed &&
      (!['agent', 'user'].includes(parsed.kind) || (token.text ?? '').trimStart().startsWith('@'))
    )
      mentions.push(parsed)
  })
  return mentions
}

export function extractMentionedAgentIds(content: string): number[] {
  return extractMentions(content).agentIds
}
export function extractMentionedUserIds(content: string): number[] {
  return extractMentions(content).userIds
}
export function extractMentionedTaskIds(content: string): number[] {
  return extractMentions(content).task_ids
}
export function extractMentionedCredentialIds(content: string): number[] {
  return extractMentions(content).credentialIds
}
export function extractMentionedRepoIds(content: string): number[] {
  return extractMentions(content).repoIds
}

function parseMentionUrl(href: string): MentionLink | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }
  if (url.protocol !== 'mention:') return null
  const kind = url.hostname,
    id = decodeURIComponent(url.pathname.slice(1))
  if (!id || !['agent', 'user', 'task', 'credential', 'repo'].includes(kind)) return null
  return { kind: kind as MentionKind, id, query: [...url.searchParams.entries()] }
}
