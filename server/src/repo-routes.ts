import { isAbsolute } from 'node:path'
import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  stringArray as jsonArray,
  stamp as now,
  objectNotFound,
  parse,
  type Register,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'
import { mapSqliteError } from './sqlite-errors.js'

const repoCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/),
      repo_type: z.enum(['git', 'local_path']),
      computer_id: z.string().nullable().optional(),
      git_url: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      local_path: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allow_init_script: z.boolean().optional(),
      init_sh: z.string().nullable().optional(),
      workdir_cache_json: z.string().nullable().optional(),
      credential_ids: z.array(z.string()).optional(),
    }),
    raw,
  )
  const sqlite = db(ctx)
  if (p.repo_type === 'git') {
    if (!p.git_url || p.computer_id || p.local_path)
      throw new RpcError(
        'InvalidParams',
        'Git repo requires git_url and forbids computer_id/local_path',
      )
  } else {
    if (
      !p.computer_id ||
      !p.local_path ||
      (!isAbsolute(p.local_path) && !p.local_path.startsWith('~/')) ||
      p.git_url
    )
      throw new RpcError(
        'InvalidParams',
        'local_path repo requires computer_id and absolute/~ path, and forbids git_url',
      )
    assertComputer(sqlite, p.computer_id)
  }
  for (const cid of new Set(p.credential_ids ?? []))
    if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
  const t = now()
  try {
    sqlite
      .prepare('INSERT INTO repos VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        p.id,
        p.repo_type,
        p.computer_id ?? null,
        p.git_url ?? null,
        p.branch ?? null,
        p.local_path ?? null,
        p.description ?? null,
        p.subdirectory ?? null,
        p.allow_init_script ? 1 : 0,
        p.init_sh ?? null,
        p.workdir_cache_json ?? null,
        JSON.stringify([...new Set(p.credential_ids ?? [])]),
        t,
        t,
      )
  } catch (e) {
    throw mapSqliteError(e)
  }
  return getRow(sqlite, 'repos', p.id)
}
const repoList: RpcHandler = async (ctx, raw) => {
  parse(strict({}), raw)
  return {
    repos: db(ctx)
      .prepare('SELECT * FROM repos ORDER BY id')
      .all()
      .map((value) => {
        const r = value as Record<string, unknown>
        return { ...r, credential_ids: jsonArray(r.credential_ids) }
      }),
  }
}
const repoGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const r = getRow(db(ctx), 'repos', p.id)
  if (!r) objectNotFound('repo', p.id)
  return { ...r, credential_ids: jsonArray(r.credential_ids) }
}
const repoUpdate: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      id: z.string(),
      repo_type: z.string().optional(),
      computer_id: z.string().nullable().optional(),
      local_path: z.string().nullable().optional(),
      git_url: z.string().nullable().optional(),
      branch: z.string().nullable().optional(),
      description: z.string().nullable().optional(),
      subdirectory: z.string().nullable().optional(),
      allow_init_script: z.boolean().optional(),
      init_sh: z.string().nullable().optional(),
      workdir_cache_json: z.string().nullable().optional(),
      credential_ids: z.array(z.string()).optional(),
    }),
    raw,
  )
  if (p.repo_type !== undefined || p.computer_id !== undefined || p.local_path !== undefined)
    throw new RpcError('ImmutableField', 'Repo identity is immutable')
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'repos', p.id)) objectNotFound('repo', p.id)
  const keys = [
    'git_url',
    'branch',
    'description',
    'subdirectory',
    'init_sh',
    'workdir_cache_json',
  ] as const
  const sets: string[] = []
  const vals: unknown[] = []
  for (const k of keys)
    if (p[k] !== undefined) {
      sets.push(`${k}=?`)
      vals.push(p[k])
    }
  if (p.allow_init_script !== undefined) {
    sets.push('allow_init_script=?')
    vals.push(p.allow_init_script ? 1 : 0)
  }
  if (p.credential_ids !== undefined) {
    for (const cid of new Set(p.credential_ids))
      if (!getRow(sqlite, 'credentials', cid)) objectNotFound('credential', cid)
    sets.push('credential_ids=?')
    vals.push(JSON.stringify([...new Set(p.credential_ids)]))
  }
  sets.push('updated_at=?')
  vals.push(now(), p.id)
  sqlite.prepare(`UPDATE repos SET ${sets.join(',')} WHERE id=?`).run(...vals)
  return repoGet(ctx, { id: p.id })
}
const repoDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  if (!getRow(sqlite, 'repos', p.id)) objectNotFound('repo', p.id)
  const used = sqlite
    .prepare(
      `SELECT 1 FROM tasks WHERE repo_id=? OR EXISTS(SELECT 1 FROM json_each(referenced_repo_ids) WHERE value=?) UNION ALL SELECT 1 FROM collections WHERE EXISTS(SELECT 1 FROM json_each(repo_ids) WHERE value=?) LIMIT 1`,
    )
    .get(p.id, p.id, p.id)
  if (used)
    throw new RpcError('ObjectInUse', 'Repo is in use', { object_type: 'repo', object_id: p.id })
  sqlite.prepare('DELETE FROM repos WHERE id=?').run(p.id)
  return { deleted: true }
}

export function registerRepoRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'repo/create': repoCreate,
    'repo/list': repoList,
    'repo/get': repoGet,
    'repo/update': repoUpdate,
    'repo/delete': repoDelete,
  }))
    register(method, handler)
}
