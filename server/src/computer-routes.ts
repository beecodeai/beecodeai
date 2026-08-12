import { z } from 'zod'
import {
  assertComputer,
  sql as db,
  getRow,
  uuid as id,
  stamp as now,
  parse,
  type Register,
  strict,
} from './business-shared.js'
import { RpcError, type RpcHandler } from './rpc.js'

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`
}
function installCommand(publicUrl: string, computerId: string): string {
  return `curl -fsSL ${shellQuote(`${publicUrl}/install-daemon.sh`)} | sh -s -- --server-url ${shellQuote(publicUrl)} --computer-id ${shellQuote(computerId)}`
}
const computerCreate: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ display_name: z.string().trim().min(1) }), raw)
  const computerId = id('computer')
  const time = now()
  db(ctx)
    .prepare(
      'INSERT INTO computers(id,display_name,daemon_endpoint,deleted_at,created_at,updated_at) VALUES(?,?,NULL,NULL,?,?)',
    )
    .run(computerId, p.display_name, time, time)
  return {
    computer_id: computerId,
    install_command: installCommand(ctx.deps.publicUrl, computerId),
  }
}
const computerList: RpcHandler = async (ctx, raw) => {
  parse(strict({ include_deleted: z.boolean().optional() }), raw)
  const include = (raw as { include_deleted?: boolean }).include_deleted
  return {
    computers: db(ctx)
      .prepare(
        `SELECT * FROM computers ${include ? '' : 'WHERE deleted_at IS NULL'} ORDER BY created_at,id`,
      )
      .all(),
  }
}
const computerGet: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  const row = getRow(db(ctx), 'computers', p.id)
  if (!row) throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.id })
  return row
}
const computerRename: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1), display_name: z.string().trim().min(1) }), raw)
  const result = db(ctx)
    .prepare('UPDATE computers SET display_name=?,updated_at=? WHERE id=?')
    .run(p.display_name, now(), p.id)
  if (!result.changes)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.id })
  return getRow(db(ctx), 'computers', p.id)
}
const computerInstall: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string().min(1) }), raw)
  assertComputer(db(ctx), p.id)
  return { computer_id: p.id, install_command: installCommand(ctx.deps.publicUrl, p.id) }
}

function candidateEndpoint(value: string): string {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    throw new RpcError('InvalidParams', 'Invalid advertise endpoint')
  }
  if (
    !['http:', 'https:'].includes(u.protocol) ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    (u.pathname && u.pathname !== '/')
  )
    throw new RpcError('InvalidParams', 'Invalid advertise endpoint')
  u.pathname = ''
  return u.toString().replace(/\/$/, '')
}
const computerRegister: RpcHandler = async (ctx, raw) => {
  const p = parse(
    strict({
      computer_id: z.string(),
      listen_port: z.number().int().min(1).max(65535),
      advertise_endpoint: z.string().optional(),
    }),
    raw,
  )
  const computer = getRow(db(ctx), 'computers', p.computer_id)
  if (!computer)
    throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.computer_id })
  if (computer.deleted_at !== null)
    throw new RpcError('ComputerDeleted', 'Computer is deleted', { computer_id: p.computer_id })
  const peer = (ctx.peerIp ?? '').replace(/^::ffff:/, '')
  const peerUrl = peer.includes(':')
    ? `http://[${peer}]:${p.listen_port}`
    : `http://${peer}:${p.listen_port}`
  const candidates = [
    ...(p.advertise_endpoint ? [candidateEndpoint(p.advertise_endpoint)] : []),
    peerUrl,
  ]
  let endpoint: string | undefined
  for (const c of new Set(candidates)) {
    try {
      const health = await ctx.deps.daemonClient.health(c, p.computer_id, ctx.requestId)
      if (health.computer_id === p.computer_id) {
        endpoint = c
        break
      }
    } catch {}
  }
  if (!endpoint) throw new RpcError('EndpointUnreachable', 'Daemon endpoint is unreachable')
  db(ctx).transaction(() =>
    db(ctx)
      .prepare(
        'UPDATE computers SET daemon_endpoint=?,updated_at=? WHERE id=? AND deleted_at IS NULL',
      )
      .run(endpoint, now(), p.computer_id),
  )()
  queueMicrotask(() => ctx.deps.coordinator.enqueueComputer(p.computer_id))
  return { computer_id: p.computer_id, daemon_endpoint: endpoint }
}
const computerDelete: RpcHandler = async (ctx, raw) => {
  const p = parse(strict({ id: z.string() }), raw)
  const sqlite = db(ctx)
  let endpoint: string | null = null
  const ids: string[] = []
  sqlite.transaction(() => {
    const c = getRow(sqlite, 'computers', p.id)
    if (!c) throw new RpcError('ComputerNotFound', 'Computer not found', { computer_id: p.id })
    if (c.deleted_at !== null) return
    endpoint = c.daemon_endpoint as string | null
    const at = now()
    for (const r of sqlite
      .prepare("SELECT id FROM sessions WHERE computer_id=? AND desired_state='active'")
      .all(p.id) as { id: string }[]) {
      sqlite
        .prepare(
          "UPDATE sessions SET desired_state='ended',desired_reason='computer_deleted',desired_ended_at=?,updated_at=? WHERE id=?",
        )
        .run(at, at, r.id)
      ids.push(r.id)
    }
    sqlite.prepare('UPDATE computers SET deleted_at=?,updated_at=? WHERE id=?').run(at, at, p.id)
  })()
  for (const sid of ids) ctx.deps.coordinator.enqueueSession(sid, endpoint ?? undefined)
  return { deleted: true }
}

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installCommand': computerInstall,
    'daemon/computer/register': computerRegister,
    'computer/delete': computerDelete,
  }))
    register(method, handler)
}
