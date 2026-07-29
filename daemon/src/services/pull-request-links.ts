import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { lexer, walkTokens } from 'marked'
import type { PullRequestLink } from '../schemas/pull-request'
import { resolveRealBin } from './real-bin'

const execFileAsync = promisify(execFile)
const HOST_CHECK_TIMEOUT_MS = 5_000
const SUCCESS_CACHE_TTL_MS = 60_000

/**
 * Parsed from a Markdown link. This is transient request data, never a Task field.
 */
export interface ResolvedPullRequestUrl {
  platform: 'github' | 'gitlab'
  host: string
  repository_path: string
  number: number
  canonical_url: string
}

/** A recognized Markdown link plus the original href needed by the renderer. */
export type ExtractedPullRequestLink = PullRequestLink

export type PullRequestHostAvailability = (
  platform: ResolvedPullRequestUrl['platform'],
  host: string,
) => Promise<boolean>

/**
 * Keeps URL parsing independent from host availability. The latter is a
 * deployment/runtime fact, while resolving a Markdown link is deterministic.
 */
export class PullRequestLinkResolver {
  constructor(private readonly isHostAvailable: PullRequestHostAvailability) {}

  async extract(content: string): Promise<ExtractedPullRequestLink[]> {
    const links = extractPullRequestLinks(content)
    const available = await Promise.all(
      links.map((link) =>
        this.isHostAvailable(link.platform as ResolvedPullRequestUrl['platform'], link.host),
      ),
    )
    return links.filter((_link, index) => available[index])
  }
}

/**
 * Caches only successful host authentication checks. Failed checks remain
 * immediately retryable so a just-completed `glab auth login` is visible on
 * the next task refresh.
 */
export class SuccessfulHostAvailabilityCache {
  private readonly successExpiresAt = new Map<string, number>()
  private readonly inFlight = new Map<string, Promise<boolean>>()

  constructor(
    private readonly check: PullRequestHostAvailability,
    private readonly now: () => number = Date.now,
  ) {}

  async isAvailable(platform: ResolvedPullRequestUrl['platform'], host: string): Promise<boolean> {
    const key = `${platform}:${host}`
    const expiresAt = this.successExpiresAt.get(key)
    if (expiresAt !== undefined && expiresAt > this.now()) return true

    const pending = this.inFlight.get(key)
    if (pending) return pending

    const check = this.check(platform, host)
      .then((available) => {
        if (available) this.successExpiresAt.set(key, this.now() + SUCCESS_CACHE_TTL_MS)
        return available
      })
      .finally(() => this.inFlight.delete(key))
    this.inFlight.set(key, check)
    return check
  }
}

async function checkPlatformHost(
  platform: ResolvedPullRequestUrl['platform'],
  host: string,
): Promise<boolean> {
  const binary = resolveRealBin(platform === 'github' ? 'gh' : 'glab')
  if (!binary) return false

  try {
    await execFileAsync(binary, ['auth', 'status', '--hostname', host], {
      timeout: HOST_CHECK_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, NO_COLOR: '1' },
    })
    return true
  } catch {
    return false
  }
}

const hostAvailability = new SuccessfulHostAvailabilityCache(checkPlatformHost)
const availableLinkResolver = new PullRequestLinkResolver((platform, host) =>
  hostAvailability.isAvailable(platform, host),
)

/** Returns only Markdown PR/MR links whose platform CLI is currently authenticated. */
export function extractAvailablePullRequestLinks(
  content: string,
): Promise<ExtractedPullRequestLink[]> {
  return availableLinkResolver.extract(content)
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
