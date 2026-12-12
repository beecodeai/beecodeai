import { sql } from 'drizzle-orm'
import { check, integer, sqliteTable, text, uniqueIndex } from 'drizzle-orm/sqlite-core'
import { MANAGED_RUNTIME_TYPES, type ManagedRuntimeType } from '../runtime/managed-runtime-manifest'

const MANAGED_RUNTIME_TYPE_ENUM = MANAGED_RUNTIME_TYPES as [
  ManagedRuntimeType,
  ...ManagedRuntimeType[],
]

/** The only durable execution fact in the Daemon main database. */
export const sessionCheckpoints = sqliteTable(
  'sessionCheckpoints',
  {
    sessionId: integer('sessionId').primaryKey(),
    taskId: integer('taskId'),
    agentId: integer('agentId'),
    runtimeType: text('runtimeType', { enum: MANAGED_RUNTIME_TYPE_ENUM }),
    runtimeSessionId: text('runtimeSessionId'),
    lastConsumedEventId: integer('lastConsumedEventId').notNull().default(0),
    /** 服务端会话的 createdAt；null = 不知道（迁移前的老行），不参与身份比对。 */
    sessionCreatedAt: integer('sessionCreatedAt'),
  },
  (table) => [
    check('sessionCheckpointsCursorNonNegative', sql`${table.lastConsumedEventId} >= 0`),
    uniqueIndex('sessionCheckpointsRuntimeIdentityUnique')
      .on(table.runtimeType, table.runtimeSessionId)
      .where(sql`${table.runtimeType} IS NOT NULL AND ${table.runtimeSessionId} IS NOT NULL`),
  ],
)
