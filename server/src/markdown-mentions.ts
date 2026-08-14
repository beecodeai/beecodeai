import { lexer, walkTokens } from 'marked'

export interface ExtractedMentions {
  credentialIds: string[]
  repoIds: string[]
}

export function extractMentions(content: string): ExtractedMentions {
  const credentialIds = new Set<string>()
  const repoIds = new Set<string>()
  if (!content) return { credentialIds: [], repoIds: [] }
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
    if (url.hostname === 'credential') credentialIds.add(id)
    if (url.hostname === 'repo') repoIds.add(id)
  })
  return { credentialIds: [...credentialIds], repoIds: [...repoIds] }
}
