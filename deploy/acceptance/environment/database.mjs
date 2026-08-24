import { runCommand, serverRoot } from './commands.mjs'

const databasePrefix = 'beecodeai_test_r'

export function buildDatabaseName(environmentId) {
  const suffix = environmentId.replaceAll('-', '').slice(-16)
  if (!/^[a-z0-9]+$/.test(suffix)) throw new Error('Environment ID cannot form a database name')
  return `${databasePrefix}${suffix}`
}

export function acceptanceDatabaseUrl(databaseName, source = process.env.PG17_APP_DATABASE_URL) {
  if (!source) throw new Error('PG17_APP_DATABASE_URL is required for local runtime testing')
  const url = new URL(source)
  url.pathname = `/${databaseName}`
  return url.toString()
}

export async function provisionAcceptanceDatabase(action, databaseName) {
  if (!['create', 'drop'].includes(action) || !databaseName.startsWith(databasePrefix)) {
    throw new Error('Invalid acceptance database provisioning request')
  }
  await runCommand(
    'npm',
    ['run', 'db:provision', '--', action, 'run', databaseName.slice(databasePrefix.length)],
    { cwd: serverRoot, env: process.env },
  )
}
