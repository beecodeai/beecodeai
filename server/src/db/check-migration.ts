import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './database.js'

const db = openDatabase(
  join(mkdtempSync(join(tmpdir(), 'beecodeai-server-db-check-')), 'server.db'),
)
db.close()
