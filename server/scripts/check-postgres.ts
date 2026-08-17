import { randomUUID } from 'node:crypto'
import { openDatabase } from '../src/db/database.js'
import { createManagedDatabase, dropManagedDatabase } from './db/provisioning.js'

const adminUrl = process.env.PG17_DATABASE_URL
const appUrl = process.env.PG17_APP_DATABASE_URL
if (!adminUrl || !appUrl)
  throw new Error('PG17_DATABASE_URL and PG17_APP_DATABASE_URL are required')
const databaseName = `beecodeai_check_${randomUUID().replaceAll('-', '').slice(0, 12)}`
try {
  const targetUrl = await createManagedDatabase({ adminUrl, appUrl, databaseName })
  const database = await openDatabase(targetUrl)
  await database.close()
} finally {
  await dropManagedDatabase({ adminUrl, databaseName })
}
