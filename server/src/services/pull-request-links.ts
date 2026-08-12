import { lexer, walkTokens } from 'marked'
import type { PullRequestLink } from '../schemas/pull-request'

/**
 * Parsed from a Markdown link. This is transient request data, never a Task field.
 */
export interface ResolvedPullRequestUrl {
  platform: 'github' | 'gitlab' | 'gitee'
  host: string
  repository_path: string
  number: number
  canonical_url: string
}

/** A recognized Markdown link plus the original href needed by the renderer. */
export type ExtractedPullRequestLink = PullRequestLink

/**
 * Returns every recognized explicit Markdown PR/MR link. Runtime capability
 * is reported when the user opens it; it must never make a valid card vanish.
 */
export async function extractAvailablePullRequestLinks(
  content: string,
): Promise<ExtractedPullRequestLink[]> {
  return extractPullRequestLinks(content)
}

/**
 * Resolves a supported pull/merge-request URL without contacting its platform.
 *
 * GitHub is intentionally limited to github.com. GitLab is path-signature based so
 * a self-managed instance needs no BeeCodeAI host configuration.
 */
export function resolvePullRequestUrl(href: string): ResolvedPullRequestUrl | null {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return null
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null

  const segments = url.pathname.split('/').filter(Boolean)
  const number = positiveInteger(segments.at(-1))
  if (number === null) return null

  const repositoryPath = (parts: string[]) => parts.join('/')
  let platform: ResolvedPullRequestUrl['platform'] | null = null
  let pathParts: string[] = []

  if (
    url.hostname.toLowerCase() === 'github.com' &&
    segments.length === 4 &&
    segments[2] === 'pull'
  ) {
    platform = 'github'
    pathParts = segments.slice(0, 2)
  } else if (
    url.protocol === 'https:' &&
    url.hostname.toLowerCase() === 'gitee.com' &&
    segments.length === 4 &&
    segments[2] === 'pulls'
  ) {
    platform = 'gitee'
    pathParts = segments.slice(0, 2)
  } else {
    const marker = segments.lastIndexOf('-')
    if (
      url.hostname.toLowerCase() !== 'github.com' &&
      marker >= 1 &&
      marker === segments.length - 3 &&
      segments[marker + 1] === 'merge_requests'
    ) {
      platform = 'gitlab'
      pathParts = segments.slice(0, marker)
    }
  }

  if (!platform || pathParts.some((part) => part.length === 0)) return null

  const canonical = new URL(url.toString())
  canonical.search = ''
  canonical.hash = ''
  canonical.pathname =
    platform === 'github'
      ? `/${repositoryPath(pathParts)}/pull/${number}`
      : platform === 'gitee'
        ? `/${repositoryPath(pathParts)}/pulls/${number}`
        : `/${repositoryPath(pathParts)}/-/merge_requests/${number}`

  return {
    platform,
    host: canonical.host,
    repository_path: repositoryPath(pathParts),
    number,
    canonical_url: canonical.toString(),
  }
}

/** Extracts explicit Markdown link tokens; bare URLs and code stay ordinary text. */
export function extractPullRequestLinks(content: string): ExtractedPullRequestLink[] {
  if (!content) return []

  const links: ExtractedPullRequestLink[] = []
  walkTokens(lexer(content), (token) => {
    // marked represents GFM bare URLs as link tokens too. Product behavior
    // intentionally enhances only explicit Markdown links (`[label](url)`).
    if (token.type !== 'link' || !token.href || !token.raw.startsWith('[')) return
    const resolved = resolvePullRequestUrl(token.href)
    if (resolved) {
      links.push({
        href: token.href,
        canonical_url: resolved.canonical_url,
        platform: resolved.platform,
        host: resolved.host,
        repository_path: resolved.repository_path,
        number: resolved.number,
      })
    }
  })
  return links
}

function positiveInteger(value: string | undefined): number | null {
  if (!value || !/^[1-9]\d*$/.test(value)) return null
  const number = Number(value)
  return Number.isSafeInteger(number) ? number : null
}
