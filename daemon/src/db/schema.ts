import { sql } from 'drizzle-orm'
import { check, integer, sqliteTable, text } from 'drizzle-orm/sqlite-core'

/** The only durable execution fact in the Daemon main database. */
export const sessionCheckpoints = sqliteTable(
  'session_checkpoints',
  {
    sessionId: text('session_id').primaryKey(),
    runtimeSessionId: text('runtime_session_id'),
    lastConsumedEventId: integer('last_consumed_event_id').notNull().default(0),
  },
  (table) => [
    check('session_checkpoints_cursor_non_negative', sql`${table.lastConsumedEventId} >= 0`),
  ],
)
