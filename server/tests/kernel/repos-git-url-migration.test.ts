import Database from 'better-sqlite3'
import { afterEach, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'

let sqlite: Database.Database | undefined
afterEach(() => sqlite?.close())

it('relaxes the git repo CHECK to allow archived v5 repos without a gitUrl', () => {
  sqlite = new Database(':memory:')
  migrateServerDatabase(sqlite)
  const insert = sqlite.prepare(
    "INSERT INTO repos(id,name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?,'Repo fixture',?,?,?,?,?,?,?,?,?,?,?,?,?)",
  )
  insert.run(1, 'git', null, null, 'main', null, 'v5 归档', null, 0, null, null, '[]', 1, 1)
  expect(sqlite.prepare('SELECT repoType,gitUrl FROM repos WHERE id=?').get(1)).toEqual({
    repoType: 'git',
    gitUrl: null,
  })
})

it('still enforces the remaining repo shape constraints after the migration', () => {
  sqlite = new Database(':memory:')
  migrateServerDatabase(sqlite)
  const insert = sqlite.prepare(
    "INSERT INTO repos(id,name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?,'Repo fixture',?,?,?,?,?,?,?,?,?,?,?,?,?)",
  )
  // git 依旧不允许 localPath
  expect(() =>
    insert.run(2, 'git', null, null, null, '/p', null, null, 0, null, null, '[]', 1, 1),
  ).toThrow()
  // local_path 依旧要求 computerId + localPath 且无 gitUrl
  expect(() =>
    insert.run(3, 'local_path', null, null, null, '/p', null, null, 0, null, null, '[]', 1, 1),
  ).toThrow()
  expect(() =>
    insert.run(
      'bad3',
      'local_path',
      'c1',
      'git@x',
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      '[]',
      1,
      1,
    ),
  ).toThrow()
  // systemTest 依旧要求三空
  expect(() =>
    insert.run(
      'bad4',
      'systemTest',
      null,
      'git@x',
      null,
      null,
      null,
      null,
      0,
      null,
      null,
      '[]',
      1,
      1,
    ),
  ).toThrow()
  expect(() =>
    insert.run('bad5', 'systemTest', 'c1', null, null, null, null, null, 0, null, null, '[]', 1, 1),
  ).toThrow()
})

it('preserves existing rows and the identity trigger across the rebuild', () => {
  sqlite = new Database(':memory:')
  migrateServerDatabase(sqlite)
  sqlite
    .prepare(
      'INSERT INTO computers(id,name,daemonEndpoint,deletedAt,createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
    )
    .run(1, 'host', null, null, 1, 1)
  sqlite
    .prepare(
      "INSERT INTO repos(id,name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(1,'Repo 1','local_path',1,NULL,NULL,'/p','d',NULL,0,NULL,NULL,'[]',7,8)",
    )
    .run()
  expect(() => sqlite.prepare('UPDATE repos SET id=2 WHERE id=1').run()).toThrow(
    /repo identity is immutable/,
  )
  expect(sqlite.prepare('SELECT * FROM repos WHERE id=?').get(1)).toMatchObject({
    repoType: 'local_path',
    localPath: '/p',
    createdAt: 7,
    updatedAt: 8,
  })
})
