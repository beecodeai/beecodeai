import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { createImportContext } from '../../scripts/v5/import-context.js'
import { buildEntityRows } from '../../scripts/v5/import-entities.js'
import { emptyRows } from '../../scripts/v5/import-types.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

let source: Database.Database | undefined

afterEach(() => source?.close())

describe('V5 entity import', () => {
  it('keeps Repo workdir_cache_json as JSON text', () => {
    source = new Database(':memory:')
    source.exec(V5_SCHEMA)
    const raw = '{"version":1,"entries":[]}'
    source
      .prepare(
        `INSERT INTO repos(
          id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,
          local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json
        ) VALUES ('repo','git','git@example.com:repo.git','main','',1,1,NULL,NULL,0,'[]',NULL,?)`,
      )
      .run(raw)

    const { context, stubRepos } = createImportContext({
      source,
      computerId: 1,
      now: 1,
      computerName: 'Computer',
    })
    const rows = emptyRows()
    buildEntityRows(context, rows, { computerName: 'Computer', stubRepos })

    expect(rows.repos[0]?.workdirCacheJson).toBe(raw)
  })

  it('imports a Git Repo without a URL as an empty temporary workspace', () => {
    source = new Database(':memory:')
    source.exec(V5_SCHEMA)
    source
      .prepare(
        `INSERT INTO repos(
          id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,
          local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json
        ) VALUES ('repo','git',NULL,'main','',1,1,'daemon','stale-path',1,'[]','echo init','{}')`,
      )
      .run()

    const { context, stubRepos } = createImportContext({
      source,
      computerId: 1,
      now: 1,
      computerName: 'Computer',
    })
    const rows = emptyRows()
    buildEntityRows(context, rows, { computerName: 'Computer', stubRepos })

    expect(rows.repos[0]).toMatchObject({
      repoType: 'empty',
      gitUrl: null,
      localPath: null,
      subdirectory: null,
      allowInitScript: false,
      initSh: null,
      workdirCacheJson: null,
    })
  })
})
