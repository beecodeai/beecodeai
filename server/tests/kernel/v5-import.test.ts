import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'
import { runV5Import, type V5ImportFs } from '../../src/services/v5-import.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

const NOW = 1786800000000

let target: Database.Database | undefined
let source: Database.Database | undefined

afterEach(() => {
  source?.close()
  target?.close()
})

function createV6(): Database.Database {
  const db = new Database(':memory:')
  migrateServerDatabase(db)
  db.prepare('INSERT INTO computers(name,createdAt,updatedAt) VALUES (?,?,?)').run('example', 1, 1)
  const computerId = Number((db.prepare('SELECT id FROM computers').get() as { id: number }).id)
  return Object.assign(db, {
    computerId,
  }) as Database.Database & { computerId: number }
}

function createV5(): Database.Database {
  const db = new Database(':memory:')
  db.exec(V5_SCHEMA)
  return db
}

const ATTACHMENT_REF = '20260801/019ed118-5560-70ba-bf51-695eeca23abe.png'
const ATTACHMENT_REF_2 = '20260801/019ed118-aaaa-70ba-bf51-695eeca23abe.png'

function seedV5(db: Database.Database): void {
  db.prepare(
    `INSERT INTO model_providers(id,env,"order",created_at,updated_at) VALUES('p1','{"A":"1"}',1,1,1)`,
  ).run()
  db.prepare(
    `INSERT INTO model_providers(id,env,"order",created_at,updated_at) VALUES('p2','{}',2,2,2)`,
  ).run()
  db.prepare(
    `INSERT INTO credentials(id,name,description,instructions,env_text,created_at,updated_at) VALUES('cred-1','LLM API Key','d','i','K=V',11,11)`,
  ).run()
  db.prepare(
    `INSERT INTO credentials(id,name,description,instructions,env_text,created_at,updated_at) VALUES('cred-2','另一个','','','',12,12)`,
  ).run()
  db.prepare(
    `INSERT INTO credential_files(id,credential_id,name,content,content_encoding,size_bytes,created_at,updated_at) VALUES(1,'cred-1','k.txt','aGVsbG8=','base64',5,11,11)`,
  ).run()
  const insertRepo = db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertRepo.run(
    'a-repo',
    'git',
    'git@github.com:o/a.git',
    'main',
    '',
    12,
    12,
    null,
    null,
    0,
    '["cred-1"]',
    null,
    null,
  )
  insertRepo.run(
    'b-repo',
    'local_path',
    null,
    null,
    '',
    13,
    13,
    null,
    '/home/ubuntu/dev/x',
    0,
    '[]',
    null,
    null,
  )
  insertRepo.run('c-repo', 'test', null, null, '', 14, 14, null, null, 0, '[]', null, null)
  const insertAgent = db.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model,message_delivery_script)
     VALUES (?,?,?,?,?,?,?,?,?,NULL)`,
  )
  insertAgent.run('glm52', '', 'p1', 1, 1, '', 'claude', 1, '')
  // fallback 名称 'GLM52' 与 'glm52' NOCASE 撞名 → 消歧 'GLM52 2'
  insertAgent.run('GLM52', '', '', 2, 2, '', 'claude', 2, '')
  insertAgent.run('kk-external', 'KK', '', 3, 3, '', 'external', 3, '')
  db.prepare(
    `INSERT INTO agent_memories(id,agent_id,content,maintained_by,created_task_id,last_used_task_id,last_activated_at,created_at,updated_at,deleted_at)
     VALUES (7,'glm52','mem','agent','a-repo_1','a-repo_2',5,6,6,NULL)`,
  ).run()
  const insertTask = db.prepare(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,closed_at,is_recurring,recurrence_rule,last_triggered_at,recurring_agent_ids,stage,dtstart,next_run_at,paused_agent_ids,description,referenced_repo_ids,workflow_stage,privileged_mode,credential_ids,executor_agent_id,reviewer_agent_id,auto_follow_up_enabled,auto_follow_up_last_activity_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertTask.run(
    'a-repo_1',
    1,
    'a-repo',
    'first task',
    'open',
    '["glm52"]',
    8,
    '["b-repo_1"]',
    20,
    21,
    null,
    0,
    null,
    null,
    '[]',
    null,
    null,
    null,
    '[]',
    '',
    '["a-repo"]',
    null,
    0,
    '["cred-1","example-prod-providers"]',
    'glm52',
    null,
    0,
    null,
  )
  insertTask.run(
    'a-repo_2',
    2,
    'a-repo',
    'mentions task',
    'open',
    '["glm52"]',
    null,
    '[]',
    20,
    21,
    null,
    0,
    null,
    null,
    '[]',
    null,
    null,
    null,
    '[]',
    'see [@glm52](mention://agent/glm52) [#first](mention://task/a-repo_1) [@boss](mention://agent/boss) [@gone](mention://agent/dead-agent) and ![img](attachment://' +
      ATTACHMENT_REF +
      ')',
    '[]',
    'proposed',
    0,
    '[]',
    'glm52',
    'glm52',
    0,
    null,
  )
  insertTask.run(
    'b-repo_1',
    1,
    'b-repo',
    'same num different repo',
    'closed',
    '[]',
    null,
    '[]',
    22,
    23,
    23,
    0,
    null,
    null,
    '[]',
    'developing',
    null,
    null,
    '[]',
    '',
    '[]',
    null,
    0,
    '[]',
    null,
    null,
    0,
    null,
  )
  // ghost-repo 行不存在：补桩 repo 占小 ID 段
  insertTask.run(
    'ghost-repo_1',
    1,
    'ghost-repo',
    'task of deleted repo',
    'closed',
    '[]',
    null,
    '[]',
    22,
    23,
    23,
    0,
    null,
    null,
    '[]',
    null,
    null,
    null,
    '[]',
    '',
    '[]',
    null,
    0,
    '[]',
    null,
    null,
    0,
    null,
  )
  const insertEvent = db.prepare(
    `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content,old_title,new_title,related_task_id,agents_added,agents_removed,old_stage,new_stage,author_task_id,agents_paused,team_members_changes,stage_action,stage_reason,cross_task_message,changes_json,workflow_action)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  type EventOpts = {
    related?: string
    added?: string
    changes?: string
    action?: string
    oldStage?: string
    newStage?: string
    authorTaskId?: string
  }
  const ev = (
    id: number,
    task: string,
    type: string,
    authorId: string,
    authorType: string,
    at: number,
    content: string | null = null,
    opts: EventOpts = {},
  ) =>
    insertEvent.run(
      id,
      task,
      type,
      authorId,
      authorType,
      at,
      content,
      null,
      null, // old_title, new_title
      opts.related ?? null,
      opts.added ?? null,
      null, // related_task_id, agents_added, agents_removed
      opts.oldStage ?? null,
      opts.newStage ?? null,
      opts.authorTaskId ?? null, // old_stage, new_stage, author_task_id
      null,
      null,
      null,
      null, // agents_paused, team_members_changes, stage_action, stage_reason
      null, // cross_task_message
      opts.changes ?? null,
      opts.action ?? null,
    )
  ev(1, 'a-repo_1', 'task_created', 'boss', 'human', 30, 'created')
  ev(2, 'a-repo_1', 'comment', '', 'human', 31, 'boss says hi')
  ev(3, 'a-repo_1', 'comment', 'glm52', 'agent', 32, 'agent reply')
  ev(4, 'a-repo_1', 'agents_updated', '', 'system', 33, null, { added: '["glm52"]' })
  ev(5, 'a-repo_1', 'agents_updated', '', 'system', 34, null, {
    changes:
      '[{"action":"assign_agent","agent_id":"dead-agent"},{"action":"pause_agent","agent_id":"glm52","from_status":"active","to_status":"paused"}]',
  })
  ev(6, 'a-repo_1', 'stage_changed', '', 'system', 35)
  ev(7, 'a-repo_1', 'tasks_linked', 'boss', 'human', 36, null, { related: 'b-repo_1' })
  ev(8, 'a-repo_1', 'workflow_action', 'boss', 'human', 37, 'go', {
    action: 'propose',
    oldStage: 'discussing',
    newStage: 'proposed',
  })
  ev(
    9,
    'a-repo_2',
    'comment',
    'dead-agent',
    'agent',
    38,
    'dead author reply with [#first](mention://task/a-repo_1)',
  )
  ev(10, 'a-repo_2', 'comment', 'boss', 'human', 39, `file [x](attachment://${ATTACHMENT_REF})`)
  const insertSession = db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
     VALUES (?,?,?,?,?,?,?,?,?,?)`,
  )
  insertSession.run(
    's1',
    'a-repo_1',
    'glm52',
    '/w',
    40,
    50,
    8,
    'claude',
    'runtime-thread-1',
    'abandoned',
  )
  insertSession.run('s2', 'a-repo_2', 'glm52', '/w', 41, null, 0, 'claude', null, null)
  insertSession.run('s3', 'ghost-repo_1', 'boss', '/w', 42, 43, 0, 'claude', null, 'failed')
  db.prepare(
    `INSERT INTO collections(id,name,repo_ids,"order",created_at,updated_at) VALUES (3,'清单A','["a-repo","ghost-repo"]',0,60,60)`,
  ).run()
  db.prepare(
    `INSERT INTO pull_requests(id,canonical_url,platform,host,repository_path,number,title,state,author,is_draft,head_label,base_label,merge_state,platform_updated_at,created_at,last_refreshed_at)
     VALUES (11,'https://github.com/o/a/pull/1','github','github.com','o/a',1,'t','open','kk',0,'b','main','clean',70,70,70)`,
  ).run()
}

function memoryFs(files: Record<string, number>): V5ImportFs {
  return {
    copyAttachment() {},
    removeAttachment() {},
    listUploadFiles() {
      return Object.entries(files).map(([relativePath, sizeBytes]) => ({
        relativePath,
        absolutePath: `/uploads/${relativePath}`,
        sizeBytes,
      }))
    },
  }
}

function runImport(
  db: Database.Database & { computerId: number },
  v5: Database.Database,
  fs?: V5ImportFs,
) {
  return runV5Import({
    target: db,
    source: v5,
    computerId: db.computerId,
    uploadsDirs: ['/uploads'],
    attachmentDir: '/attachments',
    now: NOW,
    fs: fs ?? memoryFs({ [ATTACHMENT_REF]: 100, '20260801/orphan.png': 5 }),
  })
}

describe('runV5Import', () => {
  it('imports v5 data with deterministic numeric ids, names and rewritten references', () => {
    source = createV5()
    seedV5(source)
    target = createV6()
    // 预插旧行验证清空
    target
      .prepare(
        "INSERT INTO repos(name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES ('old','git',NULL,'git@x','main',NULL,NULL,NULL,0,NULL,NULL,'[]',1,1)",
      )
      .run()

    const report = runImport(target, source)

    // 清空：旧 repo 被删，computers 保留
    expect(target.prepare('SELECT COUNT(*) AS n FROM computers').get()).toEqual({ n: 1 })

    // repos：补桩占 1，现存按 created_at 顺延 2..4；test→systemTest；local_path 挂 computer
    expect(
      target
        .prepare('SELECT id,name,repoType,computerId,gitUrl,credentialIds FROM repos ORDER BY id')
        .all(),
    ).toEqual([
      {
        id: 1,
        name: 'ghost-repo',
        repoType: 'git',
        computerId: null,
        gitUrl: null,
        credentialIds: '[]',
      },
      {
        id: 2,
        name: 'a-repo',
        repoType: 'git',
        computerId: null,
        gitUrl: 'git@github.com:o/a.git',
        credentialIds: '[1]',
      },
      {
        id: 3,
        name: 'b-repo',
        repoType: 'local_path',
        computerId: target.computerId,
        gitUrl: null,
        credentialIds: '[]',
      },
      {
        id: 4,
        name: 'c-repo',
        repoType: 'systemTest',
        computerId: null,
        gitUrl: null,
        credentialIds: '[]',
      },
    ])

    // agents：external 丢弃；fallback 名称 NOCASE 撞名消歧
    expect(
      target.prepare('SELECT id,name,providerId,computerId FROM agents ORDER BY id').all(),
    ).toEqual([
      { id: 2, name: 'glm52', providerId: 1, computerId: target.computerId },
      { id: 3, name: 'GLM52 2', providerId: null, computerId: target.computerId },
    ])

    // providers / credentials：created_at 顺延，name 保留
    expect(target.prepare('SELECT id,name FROM modelProviders ORDER BY id').all()).toEqual([
      { id: 1, name: 'p1' },
      { id: 2, name: 'p2' },
    ])
    expect(target.prepare('SELECT id,name FROM credentials ORDER BY id').all()).toEqual([
      { id: 1, name: 'LLM API Key' },
      { id: 2, name: '另一个' },
    ])
    expect(target.prepare('SELECT id,credentialId FROM credentialFiles').all()).toEqual([
      { id: 1, credentialId: 1 },
    ])

    // tasks：task id = repoId×1000+num；同 num 跨 repo 不碰撞；引用全部数字化；
    // 死 credential 剔除；mention 重写；boss/dead 保留
    expect(
      target
        .prepare(
          'SELECT id,repoId,agentIds,executorAgentId,reviewerAgentId,credentialIds,relatedIds,referencedRepoIds,workflowStage FROM tasks ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 1001,
        repoId: 1,
        agentIds: '[]',
        executorAgentId: null,
        reviewerAgentId: null,
        credentialIds: '[]',
        relatedIds: '[]',
        referencedRepoIds: '[]',
        workflowStage: 'done',
      },
      {
        id: 2001,
        repoId: 2,
        agentIds: '[2]',
        executorAgentId: 2,
        reviewerAgentId: null,
        credentialIds: '[1]',
        relatedIds: '[3001]',
        referencedRepoIds: '[2]',
        workflowStage: 'discussing',
      },
      {
        id: 2002,
        repoId: 2,
        agentIds: '[2]',
        executorAgentId: 2,
        reviewerAgentId: 2,
        credentialIds: '[]',
        relatedIds: '[]',
        referencedRepoIds: '[]',
        workflowStage: 'proposed',
      },
      {
        id: 3001,
        repoId: 3,
        agentIds: '[]',
        executorAgentId: null,
        reviewerAgentId: null,
        credentialIds: '[]',
        relatedIds: '[]',
        referencedRepoIds: '[]',
        workflowStage: 'developing',
      },
    ])
    const description = (
      target.prepare('SELECT description FROM tasks WHERE id=2002').get() as { description: string }
    ).description
    expect(description).toBe(
      'see [@glm52](mention://agent/2) [#first](mention://task/2001) [@boss](mention://agent/boss) [@gone](mention://agent/dead-agent) and ![img](attachment://' +
        ATTACHMENT_REF +
        ')',
    )

    // taskEvents：id 保留；stage_changed 丢弃；author 数字化（死 author → 墓碑 1）；
    // authorTaskId fallback 本任务；agentChanges 数字化 + 死条目剔除；mention 重写
    const events = target
      .prepare(
        'SELECT id,taskId,type,authorId,authorType,authorTaskId,content,agentChanges,relatedTaskId,workflowAction,oldStage,newStage FROM taskEvents ORDER BY id',
      )
      .all() as Array<Record<string, unknown>>
    expect(events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5, 7, 8, 9, 10])
    const byId = new Map(events.map((e) => [e.id as number, e]))
    expect(byId.get(1)).toMatchObject({ taskId: 2001, authorId: null, authorTaskId: null })
    expect(byId.get(3)).toMatchObject({ authorId: 2, authorTaskId: 2001 })
    expect(byId.get(4)).toMatchObject({
      agentChanges: JSON.stringify([{ action: 'assign_agent', agentId: 2 }]),
    })
    expect(byId.get(5)).toMatchObject({
      agentChanges: JSON.stringify([
        { action: 'pause_agent', agentId: 2, fromStatus: 'active', toStatus: 'paused' },
      ]),
    })
    expect(byId.get(7)).toMatchObject({ relatedTaskId: 3001 })
    expect(byId.get(8)).toMatchObject({
      workflowAction: 'propose',
      oldStage: 'discussing',
      newStage: 'proposed',
    })
    expect(byId.get(9)).toMatchObject({
      taskId: 2002,
      authorId: 1,
      authorTaskId: 2002,
      content: 'dead author reply with [#first](mention://task/2001)',
    })

    // sessions：按 (created_at,id) 顺序分配数字 id；孤儿（死 agent）跳过；
    // ended_reason 映射 + active 终态化；runtime_session_id 原样保留不导入（v6 无此列）
    expect(
      target
        .prepare(
          'SELECT id,taskId,agentId,computerId,desiredState,desiredReason,desiredEndedAt,lastStatus,lastStatusAt FROM sessions ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 1,
        taskId: 2001,
        agentId: 2,
        computerId: target.computerId,
        desiredState: 'ended',
        desiredReason: 'abandon',
        desiredEndedAt: 50,
        lastStatus: 'ended',
        lastStatusAt: 50,
      },
      {
        id: 2,
        taskId: 2002,
        agentId: 2,
        computerId: target.computerId,
        desiredState: 'ended',
        desiredReason: 'abandon',
        desiredEndedAt: NOW,
        lastStatus: 'ended',
        lastStatusAt: NOW,
      },
    ])

    // memories / collections：引用数字化
    expect(
      target
        .prepare(
          'SELECT id,scope,agentId,repoId,createdTaskId,lastUsedTaskId,usedTaskCount FROM memories',
        )
        .all(),
    ).toEqual([
      {
        id: 7,
        scope: 'agent',
        agentId: 2,
        repoId: null,
        createdTaskId: 2001,
        lastUsedTaskId: 2002,
        usedTaskCount: 0,
      },
    ])
    expect(target.prepare('SELECT id,name,repoIds FROM collections').all()).toEqual([
      { id: 3, name: '清单A', repoIds: '[2,1]' },
    ])
    expect(target.prepare('SELECT COUNT(*) AS n FROM pullRequests').get()).toEqual({ n: 1 })

    // attachments：引用驱动，taskId 指向首个引用任务（description 先于事件）
    expect(target.prepare('SELECT id,taskId,sizeBytes FROM attachments').all()).toEqual([
      { id: '019ed118-5560-70ba-bf51-695eeca23abe', taskId: 2002, sizeBytes: 100 },
    ])

    // FK 完整性
    expect(target.pragma('foreign_key_check')).toEqual([])

    // 对账报告
    expect(report).toMatchObject({
      taskEvents: { source: 10, imported: 9, dropped: 1 },
      agents: { source: 3, imported: 2, dropped: 1 },
      sessions: { source: 3, imported: 2, dropped: 1 },
      stubRepos: ['ghost-repo'],
      deadAuthors: [{ slug: 'dead-agent', tombstoneId: 1, events: 1 }],
      renamedNames: [{ table: 'agents', key: 'GLM52', from: 'GLM52', to: 'GLM52 2' }],
      droppedCredentialRefs: [{ task: 'a-repo_1', credential: 'example-prod-providers' }],
      droppedAgentChanges: 1,
      mentions: { rewritten: 3, keptUnmapped: 2 },
      idRanges: {
        modelProviders: { min: 1, max: 2 },
        credentials: { min: 1, max: 2 },
        repos: { min: 1, max: 4 },
        deadAuthors: { min: 1, max: 1 },
        agents: { min: 2, max: 3 },
        tasks: { min: 1001, max: 3001 },
        sessions: { min: 1, max: 2 },
      },
      attachments: { filesFound: 2, imported: 1, orphans: 1, missing: 0 },
    })
  })

  it('reports dead attachment references instead of failing the import', () => {
    source = createV5()
    seedV5(source)
    source
      .prepare(
        `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content) VALUES (11,'a-repo_2','comment','boss','human',39,'lost ![x](attachment://20260801/deadbeef-0000-7000-8000-000000000000.png)')`,
      )
      .run()
    target = createV6()

    const report = runImport(target, source)

    expect(report.attachments).toMatchObject({ missing: 1 })
    expect(report.attachments.missingRefs).toEqual([
      '20260801/deadbeef-0000-7000-8000-000000000000.png',
    ])
  })

  it('rolls back the database and cleans copied attachments when a task num overflows the stride', () => {
    source = createV5()
    seedV5(source)
    source
      .prepare(
        `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,closed_at,is_recurring,recurrence_rule,last_triggered_at,recurring_agent_ids,stage,dtstart,next_run_at,paused_agent_ids,description,referenced_repo_ids,workflow_stage,privileged_mode,credential_ids,executor_agent_id,reviewer_agent_id,auto_follow_up_enabled,auto_follow_up_last_activity_at)
         VALUES ('a-repo_1500',1500,'a-repo','overflow','open','[]',NULL,'[]',1,1,NULL,0,NULL,NULL,'[]',NULL,NULL,NULL,'[]','','[]',NULL,0,'[]',NULL,NULL,0,NULL)`,
      )
      .run()
    target = createV6()
    target
      .prepare(
        "INSERT INTO repos(name,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES ('old','git',NULL,'git@x','main',NULL,NULL,NULL,0,NULL,NULL,'[]',1,1)",
      )
      .run()

    expect(() => runImport(target, source)).toThrow(/out of range/)
    // 映射构建在事务开始前抛错：目标库完全未动
    expect(target.prepare('SELECT name FROM repos').all()).toEqual([{ name: 'old' }])
    expect(target.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 })
  })

  it('cleans already-copied attachment files when a copy fails mid-import', () => {
    source = createV5()
    seedV5(source)
    // 第二个附件引用：让附件拷贝在第 2 个失败
    source
      .prepare(
        `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content) VALUES (12,'a-repo_2','comment','boss','human',40,'more ![y](attachment://${ATTACHMENT_REF_2})')`,
      )
      .run()
    target = createV6()

    const copied: string[] = []
    const removed: string[] = []
    let copyCalls = 0
    const fs: V5ImportFs = {
      copyAttachment(_from: string, to: string) {
        copyCalls += 1
        if (copyCalls > 1) throw new Error('disk full')
        copied.push(to)
      },
      removeAttachment(path: string) {
        removed.push(path)
      },
      listUploadFiles() {
        return [
          {
            relativePath: ATTACHMENT_REF,
            absolutePath: `/uploads/${ATTACHMENT_REF}`,
            sizeBytes: 100,
          },
          {
            relativePath: ATTACHMENT_REF_2,
            absolutePath: `/uploads/${ATTACHMENT_REF_2}`,
            sizeBytes: 50,
          },
        ]
      },
    }

    expect(() => runImport(target, source, fs)).toThrow(/disk full/)
    // DB 回滚：附件表为空
    expect(target.prepare('SELECT COUNT(*) AS n FROM attachments').get()).toEqual({ n: 0 })
    // 已拷贝的第一个文件被清理
    expect(removed).toEqual(copied)
    expect(removed.length).toBe(1)
  })

  it('fails the import when an event type is neither importable nor approved-dropped', () => {
    source = createV5()
    seedV5(source)
    source
      .prepare(
        `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content) VALUES (13,'a-repo_1','title_changed','','system',45,NULL)`,
      )
      .run()
    target = createV6()

    expect(() => runImport(target, source)).toThrow(/Unknown v5 event type 'title_changed'.*13/)
    // 事务回滚：目标库未留下任何导入数据
    expect(target.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM taskEvents').get()).toEqual({ n: 0 })
  })

  it('is idempotent: importing the same source twice yields identical data', () => {
    source = createV5()
    seedV5(source)
    target = createV6()
    runImport(target, source)
    const before = {
      repos: target.prepare('SELECT * FROM repos ORDER BY id').all(),
      agents: target.prepare('SELECT * FROM agents ORDER BY id').all(),
      tasks: target.prepare('SELECT * FROM tasks ORDER BY id').all(),
      events: target.prepare('SELECT * FROM taskEvents ORDER BY id').all(),
      sessions: target.prepare('SELECT * FROM sessions ORDER BY id').all(),
    }
    runImport(target, source)
    expect(target.prepare('SELECT * FROM repos ORDER BY id').all()).toEqual(before.repos)
    expect(target.prepare('SELECT * FROM agents ORDER BY id').all()).toEqual(before.agents)
    expect(target.prepare('SELECT * FROM tasks ORDER BY id').all()).toEqual(before.tasks)
    expect(target.prepare('SELECT * FROM taskEvents ORDER BY id').all()).toEqual(before.events)
    expect(target.prepare('SELECT * FROM sessions ORDER BY id').all()).toEqual(before.sessions)

    // 导入使用显式大 id；导入后业务自增必须从 max 之上继续，不与导入行冲突
    const maxImportedId = (target.prepare('SELECT MAX(id) AS m FROM tasks').get() as { m: number })
      .m
    target
      .prepare(
        "INSERT INTO tasks(repoId,title,description,status,agentIds,pausedAgentIds,relatedIds,createdAt,updatedAt,isRecurring,recurringAgentIds,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled) VALUES (2,'new after import','','open','[]','[]','[]',1,1,0,'[]','discussing',0,'[]','[]',0)",
      )
      .run()
    const freshId = (target.prepare('SELECT MAX(id) AS m FROM tasks').get() as { m: number }).m
    expect(freshId).toBeGreaterThan(maxImportedId)
  })
})
