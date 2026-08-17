import {
  createManagedDatabase,
  type DatabaseScope,
  dropManagedDatabase,
  managedDatabaseName,
} from './db/provisioning.js'

const [action, scope, id] = process.argv.slice(2)
if (
  (action !== 'create' && action !== 'drop') ||
  (scope !== 'task' && scope !== 'run' && scope !== 'worker') ||
  !id
)
  throw new Error('Usage: provision-postgres <create|drop> <task|run|worker> <id>')
const databaseName = managedDatabaseName(scope as DatabaseScope, id)
const adminUrl = process.env.PG17_DATABASE_URL
if (!adminUrl) throw new Error('PG17_DATABASE_URL is required')
if (action === 'create') {
  const appUrl = process.env.PG17_APP_DATABASE_URL
  if (!appUrl) throw new Error('PG17_APP_DATABASE_URL is required')
  await createManagedDatabase({ adminUrl, appUrl, databaseName })
} else await dropManagedDatabase({ adminUrl, databaseName })
console.log(`${action} completed for ${databaseName}`)
