import { readFile } from 'node:fs/promises'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestDatabase, type TestDatabase } from '../fixtures/postgres.js'

const databases: TestDatabase[] = []
const migrationSql = await readFile(
  new URL('../../drizzle/0014_model-provider-config.sql', import.meta.url),
  'utf8',
)

afterEach(async () => {
  for (const database of databases.splice(0).reverse()) await database.drop()
})

async function legacyDatabase() {
  const target = await createTestDatabase('beecodeai_t43114_provider')
  databases.push(target)
  const client = new Client({ connectionString: target.appUrl })
  await client.connect()
  await client.query(`
    CREATE TABLE "modelProviders" (
      "id" integer PRIMARY KEY,
      "name" text NOT NULL,
      "env" jsonb DEFAULT '{}'::jsonb NOT NULL,
      "order" integer,
      "createdAt" bigint NOT NULL,
      "updatedAt" bigint NOT NULL
    );
    CREATE TABLE "agents" (
      "id" integer PRIMARY KEY,
      "providerId" integer,
      "runtimeType" text NOT NULL,
      "builtinModel" text DEFAULT '' NOT NULL
    );
  `)
  return { client, target }
}

async function runMigration(client: Client) {
  await client.query('BEGIN')
  try {
    await client.query(migrationSql)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  }
}

describe('Model Provider configuration migration', () => {
  it('maps representative legacy Providers and Agents to the structured fields', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query(`
        INSERT INTO "modelProviders" ("id", "name", "env", "createdAt", "updatedAt") VALUES
          (1, 'Anthropic', '{"ANTHROPIC_AUTH_TOKEN":"anth-key","ANTHROPIC_BASE_URL":"https://anthropic.test","ANTHROPIC_MODEL":"claude[1m]"}', 1, 1),
          (2, 'OpenAI', '{"OPENAI_API_KEY":"open-key","OPENAI_BASE_URL":"https://openai.test/v1","OPENAI_MODEL":"gpt-test","OPENAI_MODEL_REASONING_EFFORT":"high"}', 1, 1);
        INSERT INTO "agents" ("id", "providerId", "runtimeType", "builtinModel") VALUES
          (11, 1, 'claude', 'legacy-claude'),
          (12, 2, 'codex', 'legacy-codex'),
          (13, 2, 'codebuddy', 'legacy-codebuddy'),
          (14, 1, 'opencode', 'legacy-opencode'),
          (15, NULL, 'pi', 'builtin-model');
      `)

      await runMigration(client)

      const providers = await client.query(`
        SELECT "id", "apiKey", "anthropicUrl", "openaiUrl", "isSupportResponsesApi", "models"
        FROM "modelProviders"
        ORDER BY "id"
      `)
      expect(providers.rows).toEqual([
        {
          id: 1,
          apiKey: 'anth-key',
          anthropicUrl: 'https://anthropic.test',
          openaiUrl: null,
          isSupportResponsesApi: false,
          models: [{ id: 'claude[1m]' }],
        },
        {
          id: 2,
          apiKey: 'open-key',
          anthropicUrl: null,
          openaiUrl: 'https://openai.test/v1',
          isSupportResponsesApi: true,
          models: [{ id: 'gpt-test' }],
        },
      ])

      const legacyEnv = await client.query<{ id: number; env: unknown }>(`
        SELECT "id", "env"
        FROM "modelProviders"
        ORDER BY "id"
      `)
      expect(legacyEnv.rows).toEqual([
        {
          id: 1,
          env: {
            ANTHROPIC_AUTH_TOKEN: 'anth-key',
            ANTHROPIC_BASE_URL: 'https://anthropic.test',
            ANTHROPIC_MODEL: 'claude[1m]',
          },
        },
        {
          id: 2,
          env: {
            OPENAI_API_KEY: 'open-key',
            OPENAI_BASE_URL: 'https://openai.test/v1',
            OPENAI_MODEL: 'gpt-test',
            OPENAI_MODEL_REASONING_EFFORT: 'high',
          },
        },
      ])

      await client.query(`
        INSERT INTO "modelProviders" ("id", "name", "env", "createdAt", "updatedAt")
        VALUES (3, 'Legacy writable', '{"OPENAI_MODEL":"legacy-model"}', 1, 1);
        INSERT INTO "agents" ("id", "providerId", "runtimeType", "builtinModel")
        VALUES (16, 3, 'claude', '');
      `)

      const agents = await client.query(`
        SELECT "id", "builtinModel", "modelId", "modelApi", "reasoningEffort"
        FROM "agents"
        ORDER BY "id"
      `)
      expect(agents.rows).toEqual([
        {
          id: 11,
          builtinModel: '',
          modelId: 'claude[1m]',
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        },
        {
          id: 12,
          builtinModel: '',
          modelId: 'gpt-test',
          modelApi: 'openai.responses',
          reasoningEffort: 'high',
        },
        {
          id: 13,
          builtinModel: '',
          modelId: 'gpt-test',
          modelApi: 'openai.chat',
          reasoningEffort: null,
        },
        {
          id: 14,
          builtinModel: '',
          modelId: 'claude[1m]',
          modelApi: 'anthropic.messages',
          reasoningEffort: null,
        },
        {
          id: 15,
          builtinModel: 'builtin-model',
          modelId: null,
          modelApi: null,
          reasoningEffort: null,
        },
        {
          id: 16,
          builtinModel: '',
          modelId: null,
          modelApi: null,
          reasoningEffort: null,
        },
      ])
    } finally {
      await client.end()
    }
  })

  it('rolls back all changes when the migration SQL fails', async () => {
    const { client } = await legacyDatabase()
    try {
      await client.query('DROP TABLE "agents"')
      await client.query(`
        INSERT INTO "modelProviders" ("id", "name", "env", "createdAt", "updatedAt")
        VALUES (1, 'Invalid', '{}', 1, 1)
      `)

      await expect(runMigration(client)).rejects.toThrow()
      const columns = await client.query<{ column_name: string }>(`
        SELECT column_name
        FROM information_schema.columns
        WHERE table_name = 'modelProviders'
        ORDER BY column_name
      `)
      expect(columns.rows.map((row) => row.column_name)).toContain('env')
      expect(columns.rows.map((row) => row.column_name)).not.toContain('apiKey')
    } finally {
      await client.end()
    }
  })
})
