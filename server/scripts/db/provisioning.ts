import { Client } from 'pg'

const DATABASE_NAME = /^beecodeai_[a-z0-9_]{1,51}$/

export type DatabaseScope = 'task' | 'run' | 'worker'

export function managedDatabaseName(scope: DatabaseScope, id: string): string {
  if (!/^[a-z0-9_]{1,40}$/.test(id)) throw new Error('Invalid provisioning id')
  const prefix =
    scope === 'task' ? 'beecodeai_dev_t' : scope === 'run' ? 'beecodeai_test_r' : 'beecodeai_test_w'
  return assertManagedDatabaseName(`${prefix}${id}`)
}

export function assertManagedDatabaseName(name: string): string {
  if (!DATABASE_NAME.test(name)) throw new Error('Invalid managed database name')
  return name
}

export function databaseUrl(baseUrl: string, databaseName: string): string {
  const url = new URL(baseUrl)
  url.pathname = `/${assertManagedDatabaseName(databaseName)}`
  return url.toString()
}

export async function createManagedDatabase(options: {
  adminUrl: string
  appUrl: string
  databaseName: string
}): Promise<string> {
  const databaseName = assertManagedDatabaseName(options.databaseName)
  const appRole = new URL(options.appUrl).username
  if (!appRole) throw new Error('Application URL must include a role')
  const client = new Client({ connectionString: options.adminUrl })
  await client.connect()
  try {
    const role = await client.query<{
      rolcanlogin: boolean
      rolsuper: boolean
      rolcreatedb: boolean
      rolcreaterole: boolean
      rolreplication: boolean
      rolbypassrls: boolean
    }>(
      `SELECT rolcanlogin, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
       FROM pg_roles WHERE rolname = $1`,
      [appRole],
    )
    const permissions = role.rows[0]
    if (
      !permissions?.rolcanlogin ||
      permissions.rolsuper ||
      permissions.rolcreatedb ||
      permissions.rolcreaterole ||
      permissions.rolreplication ||
      permissions.rolbypassrls
    )
      throw new Error('Application role is missing or overprivileged')
    const existing = await client.query<{ owner: string }>(
      'SELECT pg_get_userbyid(datdba) AS owner FROM pg_database WHERE datname = $1',
      [databaseName],
    )
    if (existing.rows[0] && existing.rows[0].owner !== appRole)
      throw new Error('Managed database has an unexpected owner')
    if (existing.rowCount === 0) {
      await client.query(
        `CREATE DATABASE "${databaseName}" OWNER "${appRole.replaceAll('"', '""')}"`,
      )
      await client.query(`REVOKE CONNECT ON DATABASE "${databaseName}" FROM PUBLIC`)
    }
  } finally {
    await client.end()
  }
  return databaseUrl(options.appUrl, databaseName)
}

export async function dropManagedDatabase(options: {
  adminUrl: string
  databaseName: string
}): Promise<void> {
  const databaseName = assertManagedDatabaseName(options.databaseName)
  const client = new Client({ connectionString: options.adminUrl })
  await client.connect()
  try {
    await client.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()',
      [databaseName],
    )
    await client.query(`DROP DATABASE IF EXISTS "${databaseName}"`)
  } finally {
    await client.end()
  }
}
