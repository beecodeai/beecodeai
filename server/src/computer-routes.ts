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

export function registerComputerRoutes(register: Register) {
  for (const [method, handler] of Object.entries({
    'computer/create': computerCreate,
    'computer/list': computerList,
    'computer/get': computerGet,
    'computer/rename': computerRename,
    'computer/installCommand': computerInstall,
  }))
    register(method, handler)
}
