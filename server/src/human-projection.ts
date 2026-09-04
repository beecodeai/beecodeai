import { inArray } from 'drizzle-orm'
import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import type { ServerDependencies } from './dependencies.js'
import { users } from './db/schema.js'
import { createFileAccessPaths } from './human-file-access.js'
import type { HumanPrincipal } from './rpc.js'

function contentRefs(content: unknown): string[] {
  if (typeof content !== 'string' || content.length === 0) return []
  const refs = new Set<string>()
  const visit = (node: Nodes): void => {
    if (
      (node.type === 'link' || node.type === 'image') &&
      (node.url.startsWith('mention://attachment/') || node.url.startsWith('mention://workfile/'))
    )
      refs.add(node.url)
    if ('children' in node) for (const child of node.children) visit(child)
  }
  visit(fromMarkdown(content))
  return [...refs]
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
  principal: HumanPrincipal,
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
      fileAccessPaths: await createFileAccessPaths(deps, principal, contentRefs(row.content)),
    })),
  )
}

export async function projectHumanTask(
  deps: ServerDependencies,
  principal: HumanPrincipal,
  row: Record<string, unknown>,
) {
  return {
    ...row,
    fileAccessPaths: await createFileAccessPaths(deps, principal, contentRefs(row.description)),
  }
}

export async function projectHumanRpcResult(
  deps: ServerDependencies,
  principal: HumanPrincipal,
  method: string,
  value: unknown,
): Promise<unknown> {
  if (!value || typeof value !== 'object') return value
  const result = value as Record<string, unknown>
  if (method === 'comment/create')
    return 'authorType' in result
      ? (await projectHumanEvents(deps, principal, [result]))[0]
      : result
  if (method === 'comment/list' || method === 'task/getEvents') {
    const items = Array.isArray(result.items)
      ? await projectHumanEvents(deps, principal, result.items as Record<string, unknown>[])
      : []
    return { ...result, items }
  }
  if (method === 'task/get' || method === 'task/create' || method === 'task/update')
    return projectHumanTask(deps, principal, result)
  return value
}
