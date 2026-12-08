import type {
  PullRequestChangeSummary,
  PullRequestCheckStatus,
  PullRequestCommandResult,
  PullRequestConditionLevel,
  PullRequestFailureReason,
  PullRequestListInput,
  PullRequestMergeCondition,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
} from './pull-request-adapter-types'
import {
  PullRequestCommandError,
  PullRequestUnsupportedFilterError,
} from './pull-request-adapter-types'

const OUTPUT_LIMIT = 2_000
const RAW_VALUE_LIMIT = 200

export function normalizeOutput(value: unknown): string {
  return normalizeRawOutput(value).slice(0, OUTPUT_LIMIT)
}

export function normalizeRawOutput(value: unknown): string {
  if (typeof value !== 'string') return ''
  return value
    .replace(
      // biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI CSI prefix is ESC.
      /\x1B(?:[@-_][0-?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\x1B\\))/g,
      '',
    )
    .trim()
}

export function parseCommandJson(result: PullRequestCommandResult): Record<string, unknown> {
  if (!result.succeeded) {
    throw new PullRequestCommandError(
      result.diagnostic ?? '平台 CLI 执行失败',
      result.failure_reason ?? 'unknown',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.raw_stdout ?? result.stdout)
  } catch {
    throw new PullRequestCommandError('平台 CLI 返回了非法 JSON', 'invalid_output')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new PullRequestCommandError('平台 CLI 返回了非对象 JSON', 'invalid_output')
  }
  return parsed as Record<string, unknown>
}

export function parseCommandJsonArray(result: PullRequestCommandResult): unknown[] {
  if (!result.succeeded) {
    throw new PullRequestCommandError(
      result.diagnostic ?? '平台 CLI 执行失败',
      result.failure_reason ?? 'unknown',
    )
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(result.raw_stdout ?? result.stdout)
  } catch {
    throw new PullRequestCommandError('平台 CLI 返回了非法 JSON', 'invalid_output')
  }
  if (!Array.isArray(parsed))
    throw new PullRequestCommandError('平台 CLI 返回了非数组 JSON', 'invalid_output')
  return parsed
}

/**
 * 平台明确回答「对象不存在」的固定形态：HTTP 404、GitHub GraphQL 解析不到仓库/变更、
 * 平台 CLI 的 not found。放在超时/认证/网络之后判断，避免抢走 DNS、连接类报错。
 */
const NOT_FOUND_PATTERN =
  /\b404\b|could not resolve to (?:a )?(?:repository|pull ?request|issue)|(?:^|[^\w])not found\b/i

export function classifyFailure(
  diagnostic: string,
  killed: boolean | undefined,
  httpStatus?: number | null,
): PullRequestFailureReason {
  if (httpStatus !== undefined && httpStatus !== null) {
    if (httpStatus === 404) return 'not_found'
    if (httpStatus === 401 || httpStatus === 403) return 'unauthenticated'
    if (httpStatus === 429 || httpStatus >= 500) return 'unavailable'
    if (httpStatus >= 400) return 'rejected'
  }
  if (killed || /timed?\s*out|超时/i.test(diagnostic)) return 'timeout'
  if (
    /auth|login|credential|token|unauthorized|forbidden|401|403|未认证|未登录/i.test(diagnostic)
  ) {
    return 'unauthenticated'
  }
  if (
    /network|connection|unreachable|unavailable|dns|econn|502|503|504|网络|不可达/i.test(diagnostic)
  ) {
    return 'unavailable'
  }
  if (NOT_FOUND_PATTERN.test(diagnostic)) return 'not_found'
  return diagnostic ? 'rejected' : 'unknown'
}

export function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

export function nonNegativeInteger(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

export function requiredNonNegativeInteger(value: unknown, field: string): number {
  return nonNegativeInteger(value) ?? invalidRequiredField(field, value)
}

export function requiredPositiveInteger(value: unknown, field: string): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
    ? value
    : invalidRequiredField(field, value)
}

/**
 * A bare ISO date means midnight UTC; platform CLIs (notably glab) reject a
 * date-only string, so normalize it before formatting a platform argument.
 */
export function normalizeListInstant(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00Z` : value
}

/**
 * Rejects a list request before any platform command runs when it uses filters
 * the platform cannot express. All unsupported items are reported in one pass
 * (state value is checked separately from the filter dimensions).
 */
export function assertListFiltersSupported(
  adapter: Pick<
    PullRequestPlatformAdapter,
    'platform' | 'supportedListFilters' | 'supportedListStates'
  >,
  input: PullRequestListInput,
): void {
  const unsupported: string[] = []
  if (!adapter.supportedListStates.has(input.state)) unsupported.push(`state=${input.state}`)
  if (input.author !== undefined && !adapter.supportedListFilters.has('author'))
    unsupported.push('author')
  if (input.base !== undefined && !adapter.supportedListFilters.has('base'))
    unsupported.push('base')
  if ((input.labels?.length ?? 0) > 0 && !adapter.supportedListFilters.has('label'))
    unsupported.push('label')
  if (input.createdAfter !== undefined && !adapter.supportedListFilters.has('createdAfter'))
    unsupported.push('created-after')
  if (input.createdBefore !== undefined && !adapter.supportedListFilters.has('createdBefore'))
    unsupported.push('created-before')
  if (input.updatedAfter !== undefined && !adapter.supportedListFilters.has('updatedAfter'))
    unsupported.push('updated-after')
  if (input.updatedBefore !== undefined && !adapter.supportedListFilters.has('updatedBefore'))
    unsupported.push('updated-before')
  if (unsupported.length > 0)
    throw new PullRequestUnsupportedFilterError(adapter.platform, unsupported)
}

export function objectString(value: unknown, key: string): string | null {
  return value && typeof value === 'object'
    ? stringValue((value as Record<string, unknown>)[key])
    : null
}

export function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

export function timestampValue(value: unknown): number | null {
  const string = stringValue(value)
  if (!string) return null
  const timestamp = Date.parse(string)
  return Number.isNaN(timestamp) ? null : timestamp
}

export function normalizeText(value: unknown): string | null {
  const string = stringValue(value)
  return string ? string.toLowerCase() : null
}

export function describeRawValue(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    const serialized = JSON.stringify(value)
    return (serialized ?? String(value)).slice(0, RAW_VALUE_LIMIT)
  } catch {
    return String(value).slice(0, RAW_VALUE_LIMIT)
  }
}

export function invalidRequiredField(field: string, value: unknown = undefined): never {
  throw new PullRequestCommandError(
    `平台返回缺少或包含无效字段：${field}（原始值：${describeRawValue(value)}）`,
    'invalid_output',
  )
}

export function unavailableChangeSummary(
  platform: string,
  error: unknown,
): PullRequestChangeSummary {
  const detail = (error instanceof Error ? error.message : String(error)).trim()
  return {
    status: 'unavailable',
    reason: detail ? `${platform} 变更统计失败：${detail}` : `${platform} 统计接口未返回有效数据`,
  }
}

export function requiredString(value: unknown, field: string): string {
  return stringValue(value) ?? invalidRequiredField(field, value)
}

/** Fails with the CLI's classified reason when a create command did not run successfully. */
export function requireCommandSuccess(result: PullRequestCommandResult, label: string): void {
  if (!result.succeeded)
    throw new PullRequestCommandError(
      result.diagnostic ?? `${label} 创建失败`,
      result.failure_reason ?? 'unknown',
    )
}

/**
 * Extracts the created PR/MR URL from a CLI's stdout. Looks for the platform's
 * URL shape and takes the last match, tolerating extra status lines.
 */
export function extractCreatedPullRequestUrl(
  result: PullRequestCommandResult,
  platform: 'github' | 'gitlab',
): string {
  const label = platform === 'github' ? 'GitHub' : 'GitLab'
  requireCommandSuccess(result, label)
  const shape =
    platform === 'github'
      ? /\/pull\/[1-9]\d*(?:$|[/?#])/
      : /\/-\/merge_requests\/[1-9]\d*(?:$|[/?#])/
  const text = result.raw_stdout ?? result.stdout
  const matches = [...text.matchAll(/https?:\/\/[^\s"'`<>]+/g)].map((match) =>
    match[0].replace(/[)\].,;]+$/, ''),
  )
  const found = matches.filter((url) => shape.test(url)).at(-1)
  if (!found)
    throw new PullRequestCommandError(`${label} 创建成功但未返回变更 URL`, 'invalid_output')
  return found
}

export function requiredBoolean(value: unknown, field: string): boolean {
  return typeof value === 'boolean' ? value : invalidRequiredField(field, value)
}

export function requiredTimestamp(value: unknown, field: string): number {
  return timestampValue(value) ?? invalidRequiredField(field, value)
}

export function requiredState(value: unknown, field: string): PullRequestSnapshot['state'] {
  return mapState(value) ?? invalidRequiredField(field, value)
}

export function mapCheckStatus(status: unknown, conclusion: unknown): PullRequestCheckStatus {
  const state = normalizeText(conclusion) ?? normalizeText(status)
  if (state === 'success' || state === 'passed') return 'passed'
  if (state === 'failure' || state === 'failed' || state === 'timed_out') return 'failed'
  if (state === 'cancelled' || state === 'canceled') return 'cancelled'
  if (state === 'skipped' || state === 'neutral') return 'skipped'
  if (state === 'queued' || state === 'in_progress' || state === 'pending' || state === 'running')
    return 'pending'
  return 'unknown'
}

export function sortMergeConditions(
  conditions: PullRequestMergeCondition[],
): PullRequestMergeCondition[] {
  const weight: Record<PullRequestConditionLevel, number> = {
    blocking: 0,
    warning: 1,
    pending: 2,
    success: 3,
  }
  return conditions.sort((left, right) => weight[left.level] - weight[right.level])
}

/**
 * Some platforms compute merge state asynchronously and briefly report a
 * "still computing" value. Re-read a bounded number of times so a single view
 * returns the settled state instead of making the caller refresh.
 */
const TRANSIENT_MERGE_STATE_ATTEMPTS = 2
const TRANSIENT_MERGE_STATE_DELAY_MS = 1_200

export async function settleTransient<T>(input: {
  initial: T
  isPending: (value: T) => boolean
  read: () => Promise<T>
  attempts?: number
  delayMs?: number
}): Promise<T> {
  const attempts = input.attempts ?? TRANSIENT_MERGE_STATE_ATTEMPTS
  const delayMs = input.delayMs ?? TRANSIENT_MERGE_STATE_DELAY_MS
  let current = input.initial
  for (let index = 0; index < attempts; index += 1) {
    const pending = evaluatePending(input.isPending, current)
    if (!pending.ok || !pending.value) return current
    await new Promise<void>((resolve) => setTimeout(resolve, delayMs))
    let next: T
    try {
      next = await input.read()
    } catch {
      return current
    }
    // Malformed retry data must not replace the last usable value.
    if (!evaluatePending(input.isPending, next).ok) return current
    current = next
  }
  return current
}

function evaluatePending<T>(
  isPending: (value: T) => boolean,
  value: T,
): { ok: true; value: boolean } | { ok: false } {
  try {
    return { ok: true, value: isPending(value) }
  } catch {
    return { ok: false }
  }
}

function mapState(value: unknown): PullRequestSnapshot['state'] | null {
  switch (normalizeText(value)) {
    case 'open':
    case 'opened':
      return 'open'
    case 'closed':
      return 'closed'
    case 'merged':
      return 'merged'
    default:
      return null
  }
}
