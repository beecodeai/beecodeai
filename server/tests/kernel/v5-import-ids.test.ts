import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { buildV5IdMaps } from '../../src/services/v5-import-ids.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

let db: Database.Database | undefined

afterEach(() => {
  db?.close()
})

function createV5(): Database.Database {
  db = new Database(':memory:')
  db.exec(V5_SCHEMA)
  return db
}

function insertRepo(v5: Database.Database, id: string, createdAt: number, repoType = 'git'): void {
  v5.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
       VALUES (?,'${repoType}',NULL,NULL,'',?,?,NULL,NULL,0,'[]',NULL,NULL)`,
  ).run(id, createdAt, createdAt)
}

function insertAgent(
  v5: Database.Database,
  id: string,
  createdAt: number,
  runtimeType = 'claude',
): void {
  v5.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model)
       VALUES (?,'','',?,?, '',?,NULL,'')`,
  ).run(id, createdAt, createdAt, runtimeType)
}

function insertTask(v5: Database.Database, id: string, repoId: string, num: number): void {
  v5.prepare(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,closed_at,is_recurring,recurrence_rule,last_triggered_at,recurring_agent_ids,stage,dtstart,next_run_at,paused_agent_ids,description,referenced_repo_ids,workflow_stage,privileged_mode,credential_ids,executor_agent_id,reviewer_agent_id,auto_follow_up_enabled,auto_follow_up_last_activity_at)
       VALUES (?,?,?,?,'open','[]',NULL,'[]',1,1,NULL,0,NULL,NULL,'[]',NULL,NULL,NULL,'[]','','[]',NULL,0,'[]',NULL,NULL,0,NULL)`,
  ).run(id, num, repoId, `t-${id}`)
}

describe('buildV5IdMaps repos', () => {
  it('assigns stub (deleted) repos the small id segment sorted by slug, live repos continue', () => {
    const v5 = createV5()
    insertRepo(v5, 'live-a', 10)
    insertRepo(v5, 'live-b', 20)
    insertTask(v5, 'z-task', 'z-gone', 1) // z-gone 是补桩 repo
    insertTask(v5, 'a-task', 'a-gone', 1)
    const { maps } = buildV5IdMaps(v5)
    expect(maps.repos.get('a-gone')).toBe(1)
    expect(maps.repos.get('z-gone')).toBe(2)
    expect(maps.repos.get('live-a')).toBe(3)
    expect(maps.repos.get('live-b')).toBe(4)
  })

  it('sorts live repos by created_at then id', () => {
    const v5 = createV5()
    insertRepo(v5, 'b', 10)
    insertRepo(v5, 'a', 10)
    insertRepo(v5, 'c', 5)
    const { maps } = buildV5IdMaps(v5)
    expect(maps.repos.get('c')).toBe(1)
    expect(maps.repos.get('a')).toBe(2)
    expect(maps.repos.get('b')).toBe(3)
  })
})

describe('buildV5IdMaps agents', () => {
  it('assigns dead event authors the small id segment sorted by slug, live agents continue', () => {
    const v5 = createV5()
    insertAgent(v5, 'live1', 10)
    insertAgent(v5, 'live2', 20)
    insertAgent(v5, 'kk-external', 30, 'external')
    v5.prepare(
      `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at) VALUES (1,'x','comment','zz-dead','agent',1)`,
    ).run()
    v5.prepare(
      `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at) VALUES (2,'x','comment','aa-dead','agent',2)`,
    ).run()
    // external runtime 的 kk-external 也被事件引用 → 属于死 author（v6 不导入 external）
    v5.prepare(
      `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at) VALUES (3,'x','comment','kk-external','agent',3)`,
    ).run()
    const { maps } = buildV5IdMaps(v5)
    expect(maps.deadAuthors.get('aa-dead')).toBe(1)
    expect(maps.deadAuthors.get('kk-external')).toBe(2)
    expect(maps.deadAuthors.get('zz-dead')).toBe(3)
    expect(maps.agents.get('live1')).toBe(4)
    expect(maps.agents.get('live2')).toBe(5)
    expect(maps.agents.has('kk-external')).toBe(false)
  })

  it('ignores human/system authors when collecting dead authors', () => {
    const v5 = createV5()
    insertAgent(v5, 'live1', 10)
    v5.prepare(
      `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at) VALUES (1,'x','comment','boss','human',1)`,
    ).run()
    const { maps } = buildV5IdMaps(v5)
    expect(maps.deadAuthors.size).toBe(0)
    expect(maps.agents.get('live1')).toBe(1)
  })
})

describe('buildV5IdMaps tasks', () => {
  it('computes taskId = repoId * 1000 + num', () => {
    const v5 = createV5()
    insertRepo(v5, 'r1', 10)
    insertTask(v5, 'r1_5', 'r1', 5)
    const { maps } = buildV5IdMaps(v5)
    expect(maps.tasks.get('r1_5')).toBe(1005)
  })

  it('keeps tasks of different repos with equal num distinct', () => {
    const v5 = createV5()
    insertRepo(v5, 'ra', 10)
    insertRepo(v5, 'rb', 20)
    insertTask(v5, 'ra_2', 'ra', 2)
    insertTask(v5, 'rb_2', 'rb', 2)
    const { maps } = buildV5IdMaps(v5)
    expect(maps.tasks.get('ra_2')).toBe(1002)
    expect(maps.tasks.get('rb_2')).toBe(2002)
  })

  it('accepts num up to 999 and rejects beyond', () => {
    const v5 = createV5()
    insertRepo(v5, 'r1', 10)
    insertTask(v5, 'r1_999', 'r1', 999)
    expect(() => buildV5IdMaps(v5)).not.toThrow()
    const v5b = createV5()
    insertRepo(v5b, 'r1', 10)
    insertTask(v5b, 'r1_1000', 'r1', 1000)
    expect(() => buildV5IdMaps(v5b)).toThrow(/num .* out of range/)
  })

  it('rejects num below 1', () => {
    const v5 = createV5()
    insertRepo(v5, 'r1', 10)
    insertTask(v5, 'r1_0', 'r1', 0)
    expect(() => buildV5IdMaps(v5)).toThrow(/num .* out of range/)
  })
})

describe('buildV5IdMaps providers/credentials/sessions', () => {
  it('assigns providers and credentials by created_at then id', () => {
    const v5 = createV5()
    v5.prepare(
      `INSERT INTO model_providers(id,env,created_at,updated_at) VALUES ('p2','{}',5,5)`,
    ).run()
    v5.prepare(
      `INSERT INTO model_providers(id,env,created_at,updated_at) VALUES ('p1','{}',5,5)`,
    ).run()
    v5.prepare(
      `INSERT INTO credentials(id,name,description,instructions,env_text,created_at,updated_at) VALUES ('c1','n','','','',1,1)`,
    ).run()
    const { maps } = buildV5IdMaps(v5)
    expect(maps.providers.get('p1')).toBe(1)
    expect(maps.providers.get('p2')).toBe(2)
    expect(maps.credentials.get('c1')).toBe(1)
  })

  it('numbers importable sessions sequentially by created_at,id and skips dead-agent rows', () => {
    const v5 = createV5()
    insertRepo(v5, 'r1', 10)
    insertAgent(v5, 'live1', 10)
    insertTask(v5, 'r1_1', 'r1', 1)
    v5.prepare(
      `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
         VALUES ('s2','r1_1','live1','/w',20,NULL,0,'claude',NULL,NULL)`,
    ).run()
    v5.prepare(
      `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
         VALUES ('s1','r1_1','live1','/w',10,NULL,0,'claude',NULL,NULL)`,
    ).run()
    // 死 agent session：不占 ID
    v5.prepare(
      `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
         VALUES ('s3','r1_1','boss','/w',15,NULL,0,'claude',NULL,NULL)`,
    ).run()
    // 死 task session：不占 ID
    v5.prepare(
      `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
         VALUES ('s4','missing_1','live1','/w',25,NULL,0,'claude',NULL,NULL)`,
    ).run()
    const { maps } = buildV5IdMaps(v5)
    expect(maps.sessions.get('s1')).toBe(1)
    expect(maps.sessions.get('s2')).toBe(2)
    expect(maps.sessions.has('s3')).toBe(false)
    expect(maps.sessions.has('s4')).toBe(false)
  })
})
