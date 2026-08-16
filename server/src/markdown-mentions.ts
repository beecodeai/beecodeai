import { lexer, walkTokens } from 'marked'

export interface ExtractedMentions {
  agentIds: string[]
  taskIds: number[]
  credentialIds: string[]
  repoIds: string[]
}

export function extractMentions(content: string): ExtractedMentions {
  const agentIds = new Set<string>()
  const taskIds = new Set<number>()
  const credentialIds = new Set<string>()
  const repoIds = new Set<string>()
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
    if (url.hostname === 'agent' && id !== 'boss') agentIds.add(id)
    if (url.hostname === 'task' && /^[1-9]\d*$/.test(id)) {
      const taskId = Number(id)
      if (Number.isSafeInteger(taskId)) taskIds.add(taskId)
    }
    if (url.hostname === 'credential') credentialIds.add(id)
    if (url.hostname === 'repo') repoIds.add(id)
  })
  return {
    agentIds: [...agentIds],
    taskIds: [...taskIds],
    credentialIds: [...credentialIds],
    repoIds: [...repoIds],
  }
}
