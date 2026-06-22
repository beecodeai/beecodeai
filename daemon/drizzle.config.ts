import { defineConfig } from 'drizzle-kit'

export default defineConfig({
  out: './drizzle',
  schema: './src/db/schema.ts',
  dialect: 'sqlite',
  dbCredentials: {
    url: process.env.BEECODEAI_DB_PATH ?? '~/.beecodeai/beecodeai.db',
  },
})
