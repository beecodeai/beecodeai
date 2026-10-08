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

/**
 * 按 userId 批量取展示名；忽略 null / 非法 id。
 *
 * 同时服务两类调用：事件作者名（authorNames）与任务负责人/创建者名（task/get）。
 */
export async function userDisplayNames(
  deps: ServerDependencies,
  userIds: readonly (number | null)[],
): Promise<Map<number, string>> {
  const ids = [
    ...new Set(
      userIds
        .filter((id): id is number => Number.isInteger(id) && Number(id) > 0)
        .map((id) => Number(id)),
    ),
  ]
  if (ids.length === 0) return new Map<number, string>()
  const found = await deps.db.orm
    .select({ id: users.id, displayName: users.displayName })
    .from(users)
    .where(inArray(users.id, ids))
  return new Map(found.map((row) => [row.id, row.displayName]))
}

function authorNames(deps: ServerDependencies, rows: readonly Record<string, unknown>[]) {
  return userDisplayNames(
    deps,
    rows.filter((row) => row.authorType === 'human').map((row) => Number(row.authorId)),
  )
}

export async function projectHumanEvents(
  deps: ServerDependencies,
  signer: HumanFileSigner,
  rows: readonly Record<string, unknown>[],
): Promise<Record<string, unknown>[]> {
  const names = await authorNames(deps, rows)
  return Promise.all(
    rows.map(async (row) => ({
      ...row,
      authorDisplayName:
        row.authorType === 'human' && Number.isInteger(row.authorId)
          ? (names.get(Number(row.authorId)) ?? null)
          : null,
      fileAccessPaths: createFileAccessPaths(signer, contentRefs(row.content)),
    })),
  )
}

export async function projectHumanTask(signer: HumanFileSigner, row: Record<string, unknown>) {
  return {
    ...row,
    fileAccessPaths: createFileAccessPaths(signer, contentRefs(row.description)),
  }
}

export async function projectHumanRpcResult(
  deps: ServerDependencies,
  signer: HumanFileSigner,
  method: string,
  value: unknown,
): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  const result = value as Record<string, unknown>
  if (method === 'comment/create')
    return 'authorType' in result ? (await projectHumanEvents(deps, signer, [result]))[0] : result
  if (method === 'task/getEvents') {
    const items = Array.isArray(result.items)
      ? await projectHumanEvents(deps, signer, result.items as Record<string, unknown>[])
      : []
    return { ...result, items }
  }
  if (
    method === 'task/get' ||
    method === 'task/create' ||
    method === 'task/update' ||
    method === 'task/setPinned' ||
    method === 'task/setWatching' ||
    method === 'task/setOwner'
  )
    return projectHumanTask(signer, result)
  return value
}
