import { inArray } from 'drizzle-orm'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { users } from './db/schema.js'
import type { ServerDependencies } from './dependencies.js'
import {
  createFileAccessPaths,
  type HumanFileSigner,
  tryCanonicalFileRef,
} from './human-file-access.js'
import {
  fileRefReadAccess,
  type RepoReadActor,
  redactInvisibleChildEvents,
} from './repo-visibility.js'

function contentRefs(content: unknown): string[] {
  if (typeof content !== 'string' || content.length === 0) return []
  const refs = new Set<string>()
  const visit = (node: Nodes): void => {
    if (node.type === 'link' || node.type === 'image') {
      const ref = tryCanonicalFileRef(node.url)
      if (ref) refs.add(ref)
    }
    if ('children' in node) for (const child of node.children) visit(child)
  }
  visit(fromMarkdown(content))
  return [...refs]
}

/** 投影期按可见性过滤 ref：不可见的附件/Workfile 不签发 token（消费侧仍会 403）。 */
async function readableContentRefs(
  deps: ServerDependencies,
  actor: RepoReadActor | undefined,
  content: unknown,
): Promise<string[]> {
  const refs = contentRefs(content)
  if (!actor || refs.length === 0) return refs
  const readable: string[] = []
  for (const ref of refs) {
    const access = await fileRefReadAccess(deps.db.orm, actor, ref)
    if (access !== 'denied') readable.push(ref)
  }
  return readable
}

async function authorNames(deps: ServerDependencies, rows: readonly Record<string, unknown>[]) {
  const ids = [
    ...new Set(
      rows
        .filter((row) => row.authorType === 'human' && Number.isInteger(row.authorId))
        .map((row) => Number(row.authorId)),
    ),
  ]
  if (ids.length === 0) return new Map<number, string>()
  const found = await deps.db.orm
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, ids))
  return new Map(found.map((row) => [row.id, row.displayName]))
}

export async function projectHumanEvents(
  deps: ServerDependencies,
  signer: HumanFileSigner,
  rows: readonly Record<string, unknown>[],
  actor?: RepoReadActor,
): Promise<Record<string, unknown>[]> {
  const names = await authorNames(deps, rows)
  // child_event 内嵌被引用子任务标题/阶段：WS 与 getEvents 共用同一读侧脱敏。
  const redacted = rows.map((row) => ({ ...row }))
  await redactInvisibleChildEvents(deps.db.orm, actor ?? null, redacted)
  return Promise.all(
    redacted.map(async (row) => ({
      ...row,
      authorDisplayName:
        row.authorType === 'human' && Number.isInteger(row.authorId)
          ? (names.get(Number(row.authorId)) ?? null)
          : null,
      fileAccessPaths: createFileAccessPaths(
        signer,
        await readableContentRefs(deps, actor, row.content),
      ),
    })),
  )
}

export async function projectHumanTask(
  deps: ServerDependencies,
  signer: HumanFileSigner,
  row: Record<string, unknown>,
  actor?: RepoReadActor,
) {
  return {
    ...row,
    fileAccessPaths: createFileAccessPaths(
      signer,
      await readableContentRefs(deps, actor, row.description),
    ),
  }
}

export async function projectHumanRpcResult(
  deps: ServerDependencies,
  signer: HumanFileSigner,
  method: string,
  value: unknown,
  actor?: RepoReadActor,
): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  const result = value as Record<string, unknown>
  if (method === 'comment/create')
    return 'authorType' in result
      ? (await projectHumanEvents(deps, signer, [result], actor))[0]
      : result
  if (method === 'task/getEvents') {
    const items = Array.isArray(result.items)
      ? await projectHumanEvents(deps, signer, result.items as Record<string, unknown>[], actor)
      : []
    return { ...result, items }
  }
  if (method === 'task/get' || method === 'task/create' || method === 'task/update')
    return projectHumanTask(deps, signer, result, actor)
  return value
}
