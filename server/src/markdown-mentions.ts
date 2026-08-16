import { lexer, walkTokens } from 'marked'

export interface ExtractedMentions {
  agentIds: number[]
  taskIds: number[]
  credentialIds: number[]
  repoIds: number[]
}

function parseMentionId(id: string): number | undefined {
  if (!/^[1-9]\d*$/.test(id)) return undefined
  const value = Number(id)
  return Number.isSafeInteger(value) ? value : undefined
}

export function extractMentions(content: string): ExtractedMentions {
  const agentIds = new Set<number>()
  const taskIds = new Set<number>()
  const credentialIds = new Set<number>()
  const repoIds = new Set<number>()
  if (!content) return { agentIds: [], taskIds: [], credentialIds: [], repoIds: [] }
  walkTokens(lexer(content), (token) => {
    if (token.type !== 'link' || !token.href) return
    let url: URL
    try {
      url = new URL(token.href)
    } catch {
      return
    }
    if (url.protocol !== 'mention:') return
    const id = decodeURIComponent(url.pathname.slice(1))
    if (!id) return
    const numericId = parseMentionId(id)
    if (numericId === undefined) return
    if (url.hostname === 'agent') agentIds.add(numericId)
    if (url.hostname === 'task') taskIds.add(numericId)
    if (url.hostname === 'credential') credentialIds.add(numericId)
    if (url.hostname === 'repo') repoIds.add(numericId)
  })
  return {
    agentIds: [...agentIds],
    taskIds: [...taskIds],
    credentialIds: [...credentialIds],
    repoIds: [...repoIds],
  }
}
