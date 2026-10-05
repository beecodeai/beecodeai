import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildCredentialCatalog } from '../../src/credential-catalog.js'
import type { ServerDatabase } from '../../src/db/database.js'
import { createServerDependencies, type ServerDependencies } from '../../src/dependencies.js'
import { createTestDaemonTransport } from '../fixtures/daemon-transport.js'
import { type OpenTestDatabase, openTestDatabase } from '../fixtures/postgres.js'
import { encryptSeededSecrets } from '../fixtures/secrets.js'

let root: string
let target: OpenTestDatabase
let database: ServerDatabase
let deps: ServerDependencies

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'credential-catalog-'))
  target = await openTestDatabase('credential_catalog')
  database = target.database
  deps = createServerDependencies(database, {
    daemonTransport: createTestDaemonTransport(database),
    publicUrl: 'http://center.test',
    attachmentDir: join(root, 'attachments'),
  })
})
afterEach(async () => {
  await deps.coordinator.stop()
  await target.cleanup()
  rmSync(root, { recursive: true, force: true })
})

async function seed() {
  await target.client.query(`
    INSERT INTO "users" ("id","email","displayName","status","passwordHash","isSuperAdmin","createdAt","updatedAt")
      VALUES (1,'owner@test','Owner','active','x',true,1,1),(2,'disabled@test','Disabled','disabled','x',false,1,1),(3,'other@test','Other','active','x',false,1,1);
    INSERT INTO "repos" ("id","name","repoType","computerId","gitUrl","branch","localPath","description","subdirectory","allowInitScript","initSh","workdirCacheJson","ownerUserId","deletedAt","createdAt","updatedAt") VALUES
      (1,'Task Repo','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,3,NULL,1,1),
      (2,'Owner Repo Live','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,3,NULL,1,1),
      (3,'Owner Repo Deleted','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,3,1,1,1),
      (4,'Other Repo','git',NULL,'git:x',NULL,NULL,NULL,NULL,false,NULL,NULL,3,NULL,1,1);
    INSERT INTO "credentials" ("id","name","description","instructions","envText","ownerUserId","repoId","taskId","deletedAt","createdAt","updatedAt") VALUES
      (10,'auto','auto desc','','A=1',NULL,1,NULL,NULL,1,1),
      (11,'declared','','','B=2',NULL,2,NULL,NULL,1,1),
      (12,'shared declared','','','',NULL,4,NULL,NULL,1,1),
      (13,'shared undeclared','','','',NULL,4,NULL,NULL,1,1),
      (14,'deleted owner repo','','','',NULL,3,NULL,NULL,1,1),
      (15,'personal active','','','',1,NULL,NULL,NULL,1,1),
      (16,'personal inactive','','','',2,NULL,NULL,NULL,1,1),
      (17,'personal other','','','',3,NULL,NULL,NULL,1,1),
      (18,'task scoped','','','',NULL,NULL,1,NULL,1,1),
      (19,'other task scoped','','','',NULL,NULL,2,NULL,1,1),
      (20,'deleted','','','',NULL,1,NULL,1,1,1);
    INSERT INTO "credentialRepos" ("credentialId","repoId","autoMaterialize","createdAt","updatedAt") VALUES
      (10,1,true,1,1),(11,1,false,1,1),(12,1,false,1,1),(13,1,false,1,1),(14,1,false,1,1);
    INSERT INTO "credentialFiles" ("credentialId","name","content","contentEncoding","sizeBytes","createdAt","updatedAt") VALUES (10,'key','secret','utf8',6,1,1);
  `)
  await encryptSeededSecrets(database.orm)
}

describe('buildCredentialCatalog', () => {
  it('includes only credentials usable by the session and excludes frozen/other-owned ones', async () => {
    await seed()
    const catalog = await buildCredentialCatalog(database.orm, deps.secretBox, {
      taskId: 1,
      taskRepoId: 1,
      computerOwnerId: 1,
      declaredIds: [11, 12, 14, 15, 16, 17, 19, 20],
    })
    expect(catalog).toEqual([
      {
        credentialId: 10,
        scope: 'repo',
        source: 'auto',
        name: 'auto',
        description: 'auto desc',
        instructions: '',
        envKeys: ['A'],
        files: ['key'],
      },
      {
        credentialId: 11,
        scope: 'repo',
        source: 'declared',
        name: 'declared',
        description: '',
        instructions: '',
        envKeys: ['B'],
        files: [],
      },
      {
        credentialId: 12,
        scope: 'repo',
        source: 'declared',
        name: 'shared declared',
        description: '',
        instructions: '',
        envKeys: [],
        files: [],
      },
      {
        credentialId: 15,
        scope: 'personal',
        source: 'personal',
        name: 'personal active',
        description: '',
        instructions: '',
        envKeys: [],
        files: [],
      },
      {
        credentialId: 18,
        scope: 'task',
        source: 'task-scoped',
        name: 'task scoped',
        description: '',
        instructions: '',
        envKeys: [],
        files: [],
      },
    ])
  })

  it('does not include the canonical secrets in the catalog', async () => {
    await seed()
    const catalog = await buildCredentialCatalog(database.orm, deps.secretBox, {
      taskId: 1,
      taskRepoId: 1,
      computerOwnerId: 1,
      declaredIds: [],
    })
    expect(JSON.stringify(catalog)).not.toContain('secret')
    expect(JSON.stringify(catalog)).not.toContain('A=1')
  })
})
