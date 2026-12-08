import type {
  PullRequestAdapterDependencies,
  PullRequestChangeSummary,
  PullRequestChangeSummaryField,
  PullRequestCommandResult,
  PullRequestCreateInput,
  PullRequestFailureReason,
  PullRequestListFilter,
  PullRequestListInput,
  PullRequestListItem,
  PullRequestListResult,
  PullRequestListState,
  PullRequestMergeCondition,
  PullRequestMergeState,
  PullRequestPlatformAdapter,
  PullRequestSnapshot,
  PullRequestStatus,
  PullRequestUpdateInput,
  ResolvedPullRequestUrl,
} from './pull-request-adapter-types'
import { PullRequestCommandError } from './pull-request-adapter-types'
import {
  assertListFiltersSupported,
  classifyFailure,
  invalidRequiredField,
  nonNegativeInteger,
  normalizeOutput,
  normalizeText,
  objectString,
  objectValue,
  parseCommandJson,
  parseCommandJsonArray,
  requiredBoolean,
  requiredNonNegativeInteger,
  requiredPositiveInteger,
  requiredString,
  requiredTimestamp,
  settleTransient,
  sortMergeConditions,
  stringValue,
  unavailableChangeSummary,
} from './pull-request-adapter-utils'

/** Gitea REST page size used when counting commits/files through `tea api`. */
const PAGE_LIMIT = 50

/** Gitea 仓库可配置的合并方式（`default_merge_style`）。 */
const GITEA_MERGE_STYLES = new Set([
  'merge',
  'rebase',
  'rebase-merge',
  'squash',
  'fast-forward-only',
])

/**
 * Gitea pull request adapter over the Gitea CLI (tea).
 *
 * All reads/writes go through `tea api` so authentication is handled by the
 * customer's tea login store; BeeCodeAI never reads or stores the token.
 * Gitea has no separate merge-state field, so mergeState is derived from
 * state/draft/mergeable and kept consistent with the pullRequestSnapshot contract.
 */
interface TeaView {
  raw: Record<string, unknown>
  title: string
  body: string | null
  state: PullRequestSnapshot['state']
  isDraft: boolean
  headLabel: string
  headSha: string
  baseLabel: string
  updatedAt: number
  mergeState: PullRequestMergeState
  /** merge_base 为空：Gitea 把「算不出共同祖先」记成 empty 状态，而 empty 被 Mergeable() 放行。 */
  noMergeBase: boolean
}

function parseTeaView(raw: Record<string, unknown>): TeaView {
  const state = giteaState(raw)
  const isDraft = requiredBoolean(raw.draft, 'Gitea draft')
  const head = objectValue(raw.head)
  const base = objectValue(raw.base)
  // 只有平台已确认 mergeable 时，空 merge_base 才等于「没有共同祖先」；检查中的 PR 也可能还没算出。
  const noMergeBase = raw.mergeable === true && giteaMergeBase(raw) === ''
  return {
    raw,
    title: requiredString(raw.title, 'Gitea title'),
    body: typeof raw.body === 'string' ? raw.body : null,
    state,
    isDraft,
    // 源分支删除后 head.ref 变成内部引用 refs/pull/N/head，head.label 始终保留原分支名。
    headLabel:
      stringValue(head?.label) ??
      stringValue(head?.ref) ??
      invalidRequiredField('Gitea head.label', head),
    headSha: requiredString(head?.sha, 'Gitea head.sha'),
    baseLabel: requiredString(base?.ref, 'Gitea base.ref'),
    updatedAt: requiredTimestamp(raw.updated_at, 'Gitea updated_at'),
    mergeState: giteaMergeState(state, isDraft, raw.mergeable, noMergeBase),
    noMergeBase,
  }
}

export class TeaPullRequestAdapter implements PullRequestPlatformAdapter {
  readonly platform = 'gitea' as const
  // The Gitea list API only accepts label ids; the normalized --label is names.
  readonly supportedListFilters: ReadonlySet<PullRequestListFilter> = new Set([
    'state',
    'author',
    'base',
  ])
  // Gitea silently ignores state=merged and returns closed rows; reject it.
  readonly supportedListStates: ReadonlySet<PullRequestListState> = new Set([
    'open',
    'closed',
    'all',
  ])
  constructor(private readonly dependencies: PullRequestAdapterDependencies) {}

  async view(ref: ResolvedPullRequestUrl): Promise<PullRequestSnapshot> {
    const endpoint = `/repos/${repositoryPath(ref)}/pulls/${ref.number}`
    const detail = await settleTransient({
      initial: await this.readView(ref, endpoint),
      // 无共同祖先不会被重读改变；其余非可合并状态仍按瞬态处理。
      isPending: (value) =>
        value.state === 'open' &&
        !value.isDraft &&
        value.mergeState !== 'mergeable' &&
        !value.noMergeBase,
      read: () => this.readView(ref, endpoint),
    })
    const [changeSummary, ciStatus] = await Promise.all([
      this.changeSummary(ref, detail.raw),
      this.commitStatus(ref, detail.headSha),
    ])
    return {
      title: detail.title,
      body: detail.body,
      state: detail.state,
      author: objectString(detail.raw.user, 'login') ?? objectString(detail.raw.user, 'full_name'),
      isDraft: detail.isDraft,
      head: { label: detail.headLabel, sha: detail.headSha },
      base: { label: detail.baseLabel },
      updatedAt: detail.updatedAt,
      mergeable: detail.mergeState === 'mergeable',
      mergeState: detail.mergeState,
      mergeConditions: giteaMergeConditions({
        state: detail.state,
        mergeState: detail.mergeState,
        isDraft: detail.isDraft,
        noMergeBase: detail.noMergeBase,
        ciStatus,
      }),
      changeSummary,
    }
  }

  private async readView(ref: ResolvedPullRequestUrl, endpoint: string): Promise<TeaView> {
    return parseTeaView(await this.requestJson(ref, endpoint))
  }

  /** Minimal lifecycle facts for the merge path: the pull detail call alone. */
  async status(ref: ResolvedPullRequestUrl): Promise<PullRequestStatus> {
    const detail = await this.requestJson(ref, `/repos/${repositoryPath(ref)}/pulls/${ref.number}`)
    const base = objectValue(detail.base)
    return {
      state: giteaState(detail),
      base: { label: requiredString(base?.ref, 'Gitea base.ref') },
    }
  }

  async merge(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    // 合并方式跟随仓库设置：Gitea 的合并接口要求显式传 Do，不能省略。
    // 读设置失败时合并还没发生，直接抛给调用方按失败处理，不要落到「结果未知」。
    const style = await this.mergeStyle(ref)
    let result: PullRequestCommandResult
    try {
      // 任务分支一次性：合并后按平台原生选项删除源分支。Gitea 只对 GitHub flow
      // （真实分支）生效，且会在「同一分支还有打开的变更」「分支合并后又有新提交」
      // 「受保护 / 无权限」时保留分支；删分支失败只记日志，不影响合并结果。
      result = await this.run(ref.host, `/repos/${repositoryPath(ref)}/pulls/${ref.number}/merge`, {
        method: 'POST',
        body: JSON.stringify({ Do: style, delete_branch_after_merge: true }),
      })
    } catch (error) {
      const reason = error instanceof PullRequestCommandError ? error.reason : 'unavailable'
      return {
        succeeded: false,
        exit_code: null,
        stdout: '',
        stderr: '',
        diagnostic: error instanceof Error ? error.message : String(error),
        failure_reason: reason,
      }
    }
    const status = httpStatus(result)
    if (!result.succeeded || (status !== null && status >= 400)) {
      return {
        succeeded: false,
        exit_code: status ?? result.exit_code,
        stdout: '',
        stderr: result.stderr,
        diagnostic: await this.mergeFailureDiagnostic(ref, result, status),
        failure_reason:
          status !== null ? giteaFailureReason(status) : (result.failure_reason ?? 'unknown'),
      }
    }
    if (tryParseObject(result.raw_stdout ?? result.stdout)?.merged === false)
      return {
        succeeded: false,
        exit_code: result.exit_code,
        stdout: '',
        stderr: result.stderr,
        diagnostic: diagnosticText(result),
        failure_reason: 'rejected',
      }
    return {
      succeeded: true,
      exit_code: result.exit_code,
      stdout: normalizeOutput(result.raw_stdout ?? result.stdout),
      stderr: result.stderr,
      diagnostic: null,
    }
  }

  /** 仓库配置的合并方式；Gitea 的合并接口要求显式传 Do，不能省略。 */
  private async mergeStyle(ref: ResolvedPullRequestUrl): Promise<string> {
    const repo = await this.requestJson(ref, `/repos/${repositoryPath(ref)}`)
    const style = stringValue(repo.default_merge_style)
    // 旧版本 Gitea 不返回该字段，平台的默认方式就是 merge。
    if (style === null) return 'merge'
    if (!GITEA_MERGE_STYLES.has(style))
      invalidRequiredField('Gitea default_merge_style', repo.default_merge_style)
    return style
  }

  private async mergeFailureDiagnostic(
    ref: ResolvedPullRequestUrl,
    result: PullRequestCommandResult,
    status: number | null,
  ): Promise<string | null> {
    const gitError = gitMergeError(result)
    if (gitError !== null) return translateMergeError(gitError)
    const message = diagnosticText(result)
    if (message !== null) return message
    if (status === 409 && (await this.hasNoCommonHistory(ref))) return NO_COMMON_HISTORY_MESSAGE
    return null
  }

  /** merge_base 为空且仍 open：Gitea 算不出共同祖先，合并必然失败。 */
  private async hasNoCommonHistory(ref: ResolvedPullRequestUrl): Promise<boolean> {
    try {
      const detail = await this.requestJson(
        ref,
        `/repos/${repositoryPath(ref)}/pulls/${ref.number}`,
      )
      return giteaState(detail) === 'open' && giteaMergeBase(detail) === ''
    } catch {
      return false
    }
  }

  async close(ref: ResolvedPullRequestUrl): Promise<PullRequestCommandResult> {
    return this.runWrite(ref, { state: 'closed' })
  }

  async update(
    ref: ResolvedPullRequestUrl,
    input: PullRequestUpdateInput,
  ): Promise<PullRequestCommandResult> {
    const payload: Record<string, unknown> = {}
    if (input.title !== undefined) payload.title = input.title
    if (input.body !== undefined) payload.body = input.body
    return this.runWrite(ref, payload)
  }

  /** PATCH returns an HTTP status even when tea exits 0; normalize it to a command result. */
  private async runWrite(
    ref: ResolvedPullRequestUrl,
    payload: Record<string, unknown>,
  ): Promise<PullRequestCommandResult> {
    const endpoint = `/repos/${repositoryPath(ref)}/pulls/${ref.number}`
    const result = await this.run(ref.host, endpoint, {
      method: 'PATCH',
      body: JSON.stringify(payload),
    })
    const status = httpStatus(result)
    if (result.succeeded && (status === null || status < 400)) return result
    return {
      ...result,
      succeeded: false,
      diagnostic: diagnosticText(result) ?? result.diagnostic ?? 'tea 命令执行失败',
      failure_reason:
        status !== null ? giteaFailureReason(status) : (result.failure_reason ?? 'unknown'),
    }
  }

  async create(input: PullRequestCreateInput): Promise<{ canonicalUrl: string }> {
    // Gitea's CreatePullRequestOption has no draft field: tea/Gitea model a draft
    // as a "WIP: " title prefix. Apply it idempotently.
    const title = input.draft && !/^WIP:/i.test(input.title) ? `WIP: ${input.title}` : input.title
    const payload: Record<string, unknown> = { title, head: input.head, base: input.base }
    if (input.body !== undefined) payload.body = input.body
    const result = await this.run(
      input.host,
      `/repos/${encodeRepositoryPath(input.repositoryPath)}/pulls`,
      { method: 'POST', body: JSON.stringify(payload) },
    )
    assertTeaSuccess(result)
    const created = parseCommandJson(result)
    const url = stringValue(created.html_url) ?? stringValue(created.url)
    if (!url) invalidRequiredField('Gitea html_url', created.html_url)
    return { canonicalUrl: url }
  }

  async list(input: PullRequestListInput): Promise<PullRequestListResult> {
    assertListFiltersSupported(this, input)
    const params = new URLSearchParams()
    params.set('state', input.state)
    params.set('limit', String(input.limit))
    if (input.author !== undefined) params.set('poster', input.author)
    if (input.base !== undefined) params.set('base_branch', input.base)
    const endpoint = `/repos/${encodeRepositoryPath(input.repositoryPath)}/pulls?${params.toString()}`
    const result = await this.run(input.host, endpoint)
    assertTeaSuccess(result)
    const items = parseCommandJsonArray(result).map(giteaListItem)
    return { items, hasMore: items.length >= input.limit }
  }

  private async run(
    host: string,
    endpoint: string,
    options?: { method?: 'POST' | 'PATCH'; body?: string },
  ): Promise<PullRequestCommandResult> {
    const login = (await this.dependencies.teaLogin?.(host)) ?? null
    if (!login)
      throw new PullRequestCommandError(
        'Gitea 未登录：tea 没有该 host 的登录（请先在目标电脑完成 tea login）',
        'unauthenticated',
      )
    const args = ['api', '--include', '--login', login]
    if (options?.method !== undefined) {
      args.push('-X', options.method)
      if (options.body !== undefined) args.push('-d', options.body)
    }
    args.push(endpoint)
    const cwd = await this.dependencies.teaCwd?.()
    return this.dependencies.command('tea', args, cwd ? { cwd } : undefined)
  }

  private async requestJson(
    ref: ResolvedPullRequestUrl,
    endpoint: string,
  ): Promise<Record<string, unknown>> {
    const result = await this.run(ref.host, endpoint)
    assertTeaSuccess(result)
    return parseCommandJson(result)
  }

  private async requestJsonArray(
    ref: ResolvedPullRequestUrl,
    endpoint: string,
  ): Promise<unknown[]> {
    const result = await this.run(ref.host, endpoint)
    assertTeaSuccess(result)
    return parseCommandJsonArray(result)
  }

  /**
   * Gitea 的 `/pulls/{n}/files` 只返回文件名/状态/增删行数，不含 patch 正文；
   * files 与 commits 都固定 limit=50 分页，响应远小于 CLI 的 1MB stdout 上限。
   *
   * detail 的 changed_files/additions/deletions 只在 GitHub flow 的 PR 上计算；
   * AGit flow（head 是 refs/pull/{n}/head、没有真实分支）会整组缺失，
   * 这时用 files 页兜底；文件总数取同一响应的 X-Total-Count，页外的行数按下界标记。
   */
  private async changeSummary(
    ref: ResolvedPullRequestUrl,
    detail: Record<string, unknown>,
  ): Promise<PullRequestChangeSummary> {
    try {
      const platformChangedFileCount = optionalNonNegativeInteger(
        detail.changed_files,
        'Gitea changed_files',
      )
      const platformAddedLineCount = optionalNonNegativeInteger(detail.additions, 'Gitea additions')
      const platformDeletedLineCount = optionalNonNegativeInteger(
        detail.deletions,
        'Gitea deletions',
      )
      const [commits, filesResult] = await Promise.all([
        this.requestJsonArray(
          ref,
          `/repos/${repositoryPath(ref)}/pulls/${ref.number}/commits?limit=${PAGE_LIMIT}&page=1`,
        ),
        this.run(
          ref.host,
          `/repos/${repositoryPath(ref)}/pulls/${ref.number}/files?limit=${PAGE_LIMIT}&page=1`,
        ),
      ])
      assertTeaSuccess(filesResult)
      const files = parseCommandJsonArray(filesResult)
      const totalChangedFileCount =
        platformChangedFileCount ?? totalCountHeader(filesResult) ?? null
      const deriveLineCounts = platformAddedLineCount === null || platformDeletedLineCount === null
      let deletedFileCount = 0
      let pageAddedLineCount = 0
      let pageDeletedLineCount = 0
      for (const entry of files) {
        const file = objectValue(entry)
        const status = stringValue(file?.status)
        if (status === null) invalidRequiredField('Gitea file status', file?.status)
        if (status === 'removed') deletedFileCount += 1
        if (deriveLineCounts) {
          pageAddedLineCount += requiredNonNegativeInteger(file?.additions, 'Gitea file additions')
          pageDeletedLineCount += requiredNonNegativeInteger(
            file?.deletions,
            'Gitea file deletions',
          )
        }
      }
      const pageFull = files.length >= PAGE_LIMIT
      const truncatedFiles =
        totalChangedFileCount === null ? pageFull : totalChangedFileCount > files.length
      const lowerBoundFields: PullRequestChangeSummaryField[] = []
      if (commits.length >= PAGE_LIMIT) lowerBoundFields.push('commitCount')
      if (totalChangedFileCount === null && pageFull) lowerBoundFields.push('changedFileCount')
      if (truncatedFiles) lowerBoundFields.push('deletedFileCount')
      if (platformAddedLineCount === null && truncatedFiles) lowerBoundFields.push('addedLineCount')
      if (platformDeletedLineCount === null && truncatedFiles)
        lowerBoundFields.push('deletedLineCount')
      return {
        status: 'available',
        commitCount: commits.length,
        changedFileCount: totalChangedFileCount ?? files.length,
        deletedFileCount,
        addedLineCount: platformAddedLineCount ?? pageAddedLineCount,
        deletedLineCount: platformDeletedLineCount ?? pageDeletedLineCount,
        lowerBoundFields,
      }
    } catch (error) {
      return unavailableChangeSummary('Gitea', error)
    }
  }

  private async commitStatus(ref: ResolvedPullRequestUrl, headSha: string): Promise<GiteaCiStatus> {
    try {
      const combined = await this.requestJson(
        ref,
        `/repos/${repositoryPath(ref)}/commits/${encodeURIComponent(headSha)}/status`,
      )
      const total = nonNegativeInteger(combined.total_count)
      const state = normalizeText(combined.state)
      // Gitea reports state=pending with total_count=0 when the commit has no statuses.
      if (total === 0 || state === null) return { kind: 'none' }
      return { kind: 'available', status: mapGiteaCiState(state) }
    } catch {
      return { kind: 'unavailable' }
    }
  }
}

type GiteaCiStatus =
  | { kind: 'none' }
  | { kind: 'unavailable' }
  | { kind: 'available'; status: 'passed' | 'failed' | 'pending' | 'warning' | 'unknown' }

function repositoryPath(ref: ResolvedPullRequestUrl): string {
  return encodeRepositoryPath(ref.repositoryPath)
}

function encodeRepositoryPath(path: string): string {
  const segments = path.split('/').filter(Boolean)
  if (segments.length !== 2)
    throw new PullRequestCommandError('无效的 Gitea 仓库路径', 'invalid_output')
  return segments.map((segment) => encodeURIComponent(segment)).join('/')
}

function giteaListItem(entry: unknown): PullRequestListItem {
  const row = objectValue(entry) ?? invalidRequiredField('Gitea list item', entry)
  const head = objectValue(row.head)
  const base = objectValue(row.base)
  return {
    number: requiredPositiveInteger(row.number, 'Gitea number'),
    canonicalUrl: requiredString(row.html_url, 'Gitea html_url'),
    title: requiredString(row.title, 'Gitea title'),
    state: giteaState(row),
    isDraft: requiredBoolean(row.draft, 'Gitea draft'),
    author: objectString(row.user, 'login') ?? objectString(row.user, 'full_name'),
    headLabel:
      stringValue(head?.label) ??
      stringValue(head?.ref) ??
      invalidRequiredField('Gitea head.label', head),
    baseLabel: requiredString(base?.ref, 'Gitea base.ref'),
    updatedAt: requiredTimestamp(row.updated_at, 'Gitea updated_at'),
  }
}

function giteaState(detail: Record<string, unknown>): PullRequestSnapshot['state'] {
  if (detail.merged === true) return 'merged'
  const state = normalizeText(detail.state)
  if (state === 'open' || state === 'opened') return 'open'
  if (state === 'closed') return 'closed'
  return invalidRequiredField('Gitea state', detail.state)
}

function giteaMergeState(
  state: PullRequestSnapshot['state'],
  isDraft: boolean,
  mergeable: unknown,
  noMergeBase: boolean,
): PullRequestMergeState {
  if (state !== 'open') return 'terminal'
  if (isDraft) return 'blocked'
  if (mergeable === true) return noMergeBase ? 'blocked' : 'mergeable'
  if (mergeable === false) return 'blocked'
  if (mergeable === undefined || mergeable === null) return 'checking'
  return invalidRequiredField('Gitea mergeable', mergeable)
}

function giteaMergeConditions(input: {
  state: PullRequestSnapshot['state']
  mergeState: PullRequestMergeState
  isDraft: boolean
  noMergeBase: boolean
  ciStatus: GiteaCiStatus
}): PullRequestMergeCondition[] {
  if (input.state !== 'open') return []
  const conditions: PullRequestMergeCondition[] = []
  if (input.mergeState === 'checking') {
    conditions.push({ level: 'pending', text: '平台正在检查是否可合并' })
  } else if (input.isDraft) {
    conditions.push({ level: 'blocking', text: '该变更仍是草稿', action: 'handle' })
  } else if (input.noMergeBase) {
    conditions.push({ level: 'blocking', text: NO_COMMON_HISTORY_MESSAGE, action: 'handle' })
  } else if (input.mergeState === 'blocked') {
    conditions.push({ level: 'blocking', text: '平台判定暂不可合并', action: 'handle' })
  }
  if (input.ciStatus.kind === 'unavailable') {
    conditions.push({ level: 'warning', text: 'CI 状态暂不可用' })
  } else if (input.ciStatus.kind === 'available') {
    const status = input.ciStatus.status
    if (status === 'failed') {
      conditions.push({
        level: input.mergeState === 'mergeable' ? 'warning' : 'blocking',
        text: 'CI 未通过',
        action: 'fix_ci',
      })
    } else if (status === 'pending') {
      conditions.push({ level: 'pending', text: 'CI 检查未完成' })
    } else if (status === 'passed') {
      conditions.push({ level: 'success', text: 'CI 已通过' })
    } else if (status === 'warning') {
      conditions.push({ level: 'warning', text: 'CI 有警告' })
    } else {
      conditions.push({ level: 'warning', text: 'CI 状态未知' })
    }
  }
  return sortMergeConditions(conditions)
}

function mapGiteaCiState(
  state: string | null,
): 'passed' | 'failed' | 'pending' | 'warning' | 'unknown' {
  if (state === 'success') return 'passed'
  if (state === 'failure' || state === 'error') return 'failed'
  if (state === 'pending') return 'pending'
  if (state === 'warning') return 'warning'
  return 'unknown'
}

/** Gitea 用 omitempty 输出这三个计数：缺失表示平台没算，null 按缺失处理；畸形值仍然报错。 */
function optionalNonNegativeInteger(value: unknown, field: string): number | null {
  if (value === undefined || value === null) return null
  return requiredNonNegativeInteger(value, field)
}

/** files 分页响应头里的精确文件总数；`tea api --include` 把响应头写到 stderr。 */
function totalCountHeader(result: PullRequestCommandResult): number | null {
  const match = /^x-total-count:\s*(\d+)\s*$/im.exec(result.stderr)
  return match ? nonNegativeInteger(Number(match[1])) : null
}

/**
 * `tea api` exits 0 even for HTTP 4xx/5xx (the body is the API error JSON), so the
 * `--include` status line is authoritative; exit status alone is not enough.
 */
function assertTeaSuccess(result: PullRequestCommandResult): void {
  const status = httpStatus(result)
  if (!result.succeeded || (status !== null && status >= 400)) throw teaCommandError(result)
}

function teaCommandError(result: PullRequestCommandResult): PullRequestCommandError {
  const status = httpStatus(result)
  const reason =
    status !== null
      ? giteaFailureReason(status)
      : (result.failure_reason ?? classifyFailure(result.diagnostic ?? '', false))
  return new PullRequestCommandError(
    diagnosticText(result) ?? result.diagnostic ?? 'tea 命令执行失败',
    reason,
  )
}

/** Reads the HTTP status emitted by `tea api --include` (stderr) or the body. */
function httpStatus(result: PullRequestCommandResult): number | null {
  for (const text of [result.stderr, result.raw_stdout ?? '', result.stdout]) {
    const match = /^HTTP\/[\d.]+ (\d{3})/m.exec(text)
    if (match) return Number(match[1])
  }
  return null
}

function giteaFailureReason(status: number): PullRequestFailureReason {
  if (status === 401 || status === 403) return 'unauthenticated'
  if (status === 404 || status === 429 || status >= 500) return 'unavailable'
  if (status >= 400) return 'rejected'
  return 'unknown'
}

function diagnosticText(result: PullRequestCommandResult): string | null {
  const message = stringValue(tryParseObject(result.raw_stdout ?? result.stdout)?.message)
  if (message) return message
  return result.diagnostic
}

/**
 * 合并失败时 Gitea 返回 MergeError（{Style, StdOut, StdErr}），不是 {"message": ...}；
 * 只认 message 会把 git 的真实原因（如 unrelated histories）丢掉。
 *
 * Gitea 1.27 对无共同历史的 409 有时连 MergeError body 都不返回（空 body）；
 * 这时回读 PR 的 merge_base 补原因（空串 = 平台算不出共同祖先）。
 */
function gitMergeError(result: PullRequestCommandResult): string | null {
  const body = tryParseObject(result.raw_stdout ?? result.stdout)
  return stringValue(body?.StdErr)?.trim() || stringValue(body?.StdOut)?.trim() || null
}

const NO_COMMON_HISTORY_MESSAGE = '该变更与目标分支没有共同历史，无法合并；需要基于目标分支重新提交'

/** Gitea 的 merge_base：空串表示平台算不出共同祖先；缺失或非字符串按未知处理，不据此判定。 */
function giteaMergeBase(detail: Record<string, unknown>): string | null {
  return typeof detail.merge_base === 'string' ? detail.merge_base : null
}

/** 只有「没有共同祖先」这条平台英文报错需要翻成用户能照着处理的话。 */
function translateMergeError(text: string): string {
  return /refusing to merge unrelated histories/i.test(text) ? NO_COMMON_HISTORY_MESSAGE : text
}

function tryParseObject(body: string): Record<string, unknown> | null {
  try {
    return objectValue(JSON.parse(body) as unknown)
  } catch {
    return null
  }
}
