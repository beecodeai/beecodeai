import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    globalSetup: ['tests/global-setup.ts'],
    include: [
      'tests/db/sqlite-backend.test.ts',
      'tests/db/session-checkpoints.test.ts',
      'tests/db/ownership-schema.test.ts',
      'tests/db/database-env.test.ts',
      'tests/session/message-store.test.ts',
      'tests/session/message-writer-reader.test.ts',
    ],
    setupFiles: ['tests/setup.ts'],
  },
})
