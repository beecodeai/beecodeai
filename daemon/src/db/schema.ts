import { sql } from 'drizzle-orm'
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** The only durable execution fact in the Daemon main database. */
export const sessionCheckpoints = sqliteTable(
  'sessionCheckpoints',
  {
    sessionId: text('sessionId').primaryKey(),
    runtimeSessionId: text('runtimeSessionId'),
    lastConsumedEventId: integer('lastConsumedEventId').notNull().default(0),
  },
  (table) => [
    check('sessionCheckpoints_cursor_non_negative', sql`${table.lastConsumedEventId} >= 0`),
  ],
)
