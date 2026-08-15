import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { migrateServerDatabase } from '../../src/db/migrations.js'
import { runV5Import, type V5ImportFs } from '../../src/services/v5-import.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

const COMPUTER_ID = 'computer_example'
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
  db.prepare(
    'INSERT INTO computers(id,displayName,daemonEndpoint,deletedAt,createdAt,updatedAt) VALUES(?,?,NULL,NULL,?,?)',
  ).run(COMPUTER_ID, 'example', 1, 1)
  return db
}

function createV5(): Database.Database {
  const db = new Database(':memory:')
  db.exec(V5_SCHEMA)
  return db
}

function seedV5(db: Database.Database): void {
  db.prepare(
    `INSERT INTO model_providers(id,env,"order",created_at,updated_at) VALUES('example-mimopro','{"A":"1"}',1,10,10)`,
  ).run()
  db.prepare(
    `INSERT INTO credentials(id,name,description,instructions,env_text,created_at,updated_at) VALUES('cred-1','n','d','i','K=V',11,11)`,
  ).run()
  db.prepare(
    `INSERT INTO credential_files(id,credential_id,name,content,content_encoding,size_bytes,created_at,updated_at) VALUES(1,'cred-1','k.txt','aGVsbG8=','base64',5,11,11)`,
  ).run()
  db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
     VALUES ('beecodeai','git','git@github.com:o/r.git','main','',12,12,NULL,NULL,0,'[]',NULL,NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
     VALUES ('local-repo','local_path',NULL,NULL,'',13,13,NULL,'/home/ubuntu/dev/x',0,'[]',NULL,NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO repos(id,repo_type,git_url,branch,description,created_at,updated_at,subdirectory,local_path,allow_init_script,credential_ids,init_sh,workdir_cache_json)
     VALUES ('__system_test__','test',NULL,NULL,'',14,14,NULL,NULL,0,'[]',NULL,NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model,message_delivery_script)
     VALUES ('glm52','GLM','','1',1,'','claude',1,'',NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO agents(id,display_name,provider_id,created_at,updated_at,description,runtime_type,"order",builtin_model,message_delivery_script)
     VALUES ('kk-cc3','KK','','1',1,'','external',2,'','webhook-code')`,
  ).run()
  db.prepare(
    `INSERT INTO agent_memories(id,agent_id,content,maintained_by,created_task_id,last_used_task_id,last_activated_at,created_at,updated_at,deleted_at)
     VALUES (7,'glm52','mem','agent','t1','t2',5,6,6,NULL)`,
  ).run()
  const insertTask = db.prepare(
    `INSERT INTO tasks(id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,closed_at,is_recurring,recurrence_rule,last_triggered_at,recurring_agent_ids,stage,dtstart,next_run_at,paused_agent_ids,description,referenced_repo_ids,workflow_stage,privileged_mode,credential_ids,executor_agent_id,reviewer_agent_id,auto_follow_up_enabled,auto_follow_up_last_activity_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  )
  insertTask.run(
    't1',
    1,
    'beecodeai',
    'wf stage task',
    'closed',
    '["glm52"]',
    9,
    '[]',
    20,
    21,
    21,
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
    'proposed',
    0,
    '[]',
    'glm52',
    null,
    0,
    null,
  )
  insertTask.run(
    't2',
    2,
    'beecodeai',
    'legacy stage task',
    'closed',
    '["glm52"]',
    3,
    '[]',
    20,
    21,
    21,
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
  insertTask.run(
    't3',
    3,
    'beecodeai',
    'no stage task',
    'open',
    '["glm52"]',
    4,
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
    'uses ![img](attachment://20260801/019ed118-5560-70ba-bf51-695eeca23abe.png)',
    '[]',
    null,
    0,
    '[]',
    'glm52',
    'glm52',
    0,
    null,
  )
  insertTask.run(
    't4',
    4,
    'local-repo',
    'closed no stage',
    'closed',
    '[]',
    null,
    '[]',
    20,
    21,
    21,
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
    1,
    '["cred-1"]',
    null,
    null,
    0,
    null,
  )
  insertTask.run(
    't5',
    5,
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
  insertEvent.run(
    1,
    't1',
    'task_created',
    'boss',
    'human',
    30,
    'created',
    'old',
    'new',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    2,
    't1',
    'comment',
    '',
    'human',
    31,
    'boss says hi',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    3,
    't1',
    'comment',
    'glm52',
    'agent',
    32,
    'agent reply',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    4,
    't1',
    'agents_updated',
    '',
    'system',
    33,
    null,
    null,
    null,
    null,
    '["glm52"]',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    5,
    't1',
    'agents_updated',
    '',
    'system',
    34,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    '[{"action":"pause_agent","agent_id":"glm52","from_status":"active","to_status":"paused"}]',
    null,
  )
  insertEvent.run(
    6,
    't1',
    'stage_changed',
    '',
    'system',
    35,
    null,
    null,
    null,
    null,
    null,
    null,
    'dsreview',
    'prmerge',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    7,
    't1',
    'tasks_linked',
    'boss',
    'human',
    36,
    null,
    null,
    null,
    't2',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  insertEvent.run(
    8,
    't1',
    'workflow_action',
    'boss',
    'human',
    37,
    'go',
    null,
    null,
    null,
    null,
    null,
    'discussing',
    'proposed',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    'propose',
  )
  insertEvent.run(
    9,
    't1',
    'comment',
    'glm52',
    'agent',
    38,
    'file [x](attachment://20260801/019ed118-5560-70ba-bf51-695eeca23abe.png)',
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
    null,
  )
  db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
     VALUES ('s1','t1','glm52','/w',40,50,9,'claude',NULL,'abandoned')`,
  ).run()
  db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
     VALUES ('s2','t3','glm52','/w',41,NULL,0,'claude',NULL,NULL)`,
  ).run()
  db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
     VALUES ('s3','t5','boss','/w',42,43,0,'claude',NULL,'abandoned')`,
  ).run()
  db.prepare(
    `INSERT INTO sessions(id,task_id,agent_id,workdir,created_at,ended_at,last_consumed_event_id,runtime_type,runtime_session_id,ended_reason)
     VALUES ('s4','t1','glm52','/w',44,45,0,'claude',NULL,'failed')`,
  ).run()
  db.prepare(
    `INSERT INTO collections(id,name,repo_ids,"order",created_at,updated_at) VALUES (3,'c','["beecodeai"]',0,60,60)`,
  ).run()
  db.prepare(
    `INSERT INTO pull_requests(id,canonical_url,platform,host,repository_path,number,title,state,author,is_draft,head_label,base_label,merge_state,platform_updated_at,created_at,last_refreshed_at)
     VALUES (11,'https://github.com/o/r/pull/1','github','github.com','o/r',1,'t','open','kk',0,'b','main','clean',70,70,70)`,
  ).run()
}

function memoryFs(files: Record<string, number>): V5ImportFs {
  return {
    copyAttachment() {},
    listUploadFiles() {
      return Object.entries(files).map(([relativePath, sizeBytes]) => ({
        relativePath,
        absolutePath: `/uploads/${relativePath}`,
        sizeBytes,
      }))
    },
  }
}

describe('runV5Import', () => {
  it('imports v5 data into a migrated v6 database with all conversions applied', () => {
    source = createV5()
    seedV5(source)
    target = createV6()
    target
      .prepare(
        "INSERT INTO repos(id,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES ('beecodeai','git',NULL,'git@github.com:o/r.git','main',NULL,NULL,NULL,0,NULL,NULL,'[]',1,1)",
      )
      .run()
    target
      .prepare(
        "INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES ('old-task',1,'beecodeai','smoke','d','closed','[]','[]',NULL,NULL,NULL,'[]',1,1,1,0,NULL,NULL,NULL,'[]',NULL,'discussing',0,'[]','[]',0,NULL)",
      )
      .run()

    const report = runV5Import({
      target,
      source,
      computerId: COMPUTER_ID,
      uploadsDirs: ['/uploads'],
      attachmentDir: '/attachments',
      now: NOW,
      fs: memoryFs({
        '20260801/019ed118-5560-70ba-bf51-695eeca23abe.png': 100,
        '20260801/orphan.png': 5,
      }),
    })

    // 清空：旧测试任务被删，computers 保留
    expect(target.prepare('SELECT id FROM tasks').all()).toHaveLength(5)
    expect(target.prepare('SELECT id FROM computers').all()).toEqual([{ id: COMPUTER_ID }])

    // repos：test→systemTest、local_path 挂 computer、git 无 computer
    expect(
      target.prepare('SELECT id,repoType,computerId,gitUrl FROM repos ORDER BY id').all(),
    ).toEqual([
      { id: '__system_test__', repoType: 'systemTest', computerId: null, gitUrl: null },
      {
        id: 'beecodeai',
        repoType: 'git',
        computerId: null,
        gitUrl: 'git@github.com:o/r.git',
      },
      { id: 'ghost-repo', repoType: 'git', computerId: null, gitUrl: null },
      { id: 'local-repo', repoType: 'local_path', computerId: COMPUTER_ID, gitUrl: null },
    ])

    // agents：external 丢弃、provider 空→NULL、挂 computer
    expect(target.prepare('SELECT id,providerId,computerId FROM agents').all()).toEqual([
      { id: 'glm52', providerId: null, computerId: COMPUTER_ID },
    ])

    // tasks：workflowStage 三条合成路径
    expect(
      target.prepare('SELECT id,workflowStage,privilegedMode FROM tasks ORDER BY num').all(),
    ).toEqual([
      { id: 't1', workflowStage: 'proposed', privilegedMode: 0 },
      { id: 't2', workflowStage: 'developing', privilegedMode: 0 },
      { id: 't3', workflowStage: 'discussing', privilegedMode: 0 },
      { id: 't4', workflowStage: 'done', privilegedMode: 1 },
      { id: 't5', workflowStage: 'done', privilegedMode: 0 },
    ])

    // taskEvents：id 保留、stage_changed 丢弃、author 修整、agentChanges 合成
    const events = target
      .prepare(
        'SELECT id,taskId,type,authorId,authorType,authorTaskId,content,agentChanges,relatedTaskId,workflowAction,oldStage,newStage FROM taskEvents ORDER BY id',
      )
      .all() as Array<Record<string, unknown>>
    expect(events.map((e) => e.id)).toEqual([1, 2, 3, 4, 5, 7, 8, 9])
    const byId = new Map(events.map((e) => [e.id as number, e]))
    expect(byId.get(2)).toMatchObject({ authorId: null, authorTaskId: null })
    expect(byId.get(3)).toMatchObject({ authorId: 'glm52', authorTaskId: 't1' })
    expect(byId.get(4)).toMatchObject({
      agentChanges: JSON.stringify([{ action: 'assign_agent', agentId: 'glm52' }]),
    })
    expect(byId.get(5)).toMatchObject({
      agentChanges: JSON.stringify([
        { action: 'pause_agent', agentId: 'glm52', fromStatus: 'active', toStatus: 'paused' },
      ]),
    })
    expect(byId.get(7)).toMatchObject({ relatedTaskId: 't2' })
    expect(byId.get(8)).toMatchObject({
      workflowAction: 'propose',
      oldStage: 'discussing',
      newStage: 'proposed',
    })
    expect(byId.get(9)).toMatchObject({ authorTaskId: 't1' })

    // sessions：ended 映射 + active 终态化
    expect(
      target
        .prepare(
          'SELECT id,desiredState,desiredReason,desiredEndedAt,lastStatus,lastStatusAt FROM sessions ORDER BY id',
        )
        .all(),
    ).toEqual([
      {
        id: 's1',
        desiredState: 'ended',
        desiredReason: 'abandon',
        desiredEndedAt: 50,
        lastStatus: 'ended',
        lastStatusAt: 50,
      },
      {
        id: 's2',
        desiredState: 'ended',
        desiredReason: 'abandon',
        desiredEndedAt: NOW,
        lastStatus: 'ended',
        lastStatusAt: NOW,
      },
      {
        id: 's4',
        desiredState: 'ended',
        desiredReason: 'abandon',
        desiredEndedAt: 45,
        lastStatus: 'failed',
        lastStatusAt: 45,
      },
    ])

    // attachments：引用的建行，孤儿不建行
    expect(target.prepare('SELECT * FROM attachments').all()).toEqual([
      {
        id: '019ed118-5560-70ba-bf51-695eeca23abe',
        taskId: 't3',
        filename: '019ed118-5560-70ba-bf51-695eeca23abe.png',
        extension: 'png',
        mediaType: 'image/png',
        sizeBytes: 100,
        createdAt: Date.UTC(2026, 7, 1),
      },
    ])

    // 直迁表
    expect(target.prepare('SELECT COUNT(*) AS n FROM modelProviders').get()).toEqual({ n: 1 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM credentials').get()).toEqual({ n: 1 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM credentialFiles').get()).toEqual({ n: 1 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM agentMemories').get()).toEqual({ n: 1 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM collections').get()).toEqual({ n: 1 })
    expect(target.prepare('SELECT COUNT(*) AS n FROM pullRequests').get()).toEqual({ n: 1 })

    // FK 完整性
    expect(target.pragma('foreign_key_check')).toEqual([])

    // sessions 导入时跳过引用不存在 agent 的孤儿（真实数据里 55 条 agent_id='boss' 残留）
    expect(target.prepare('SELECT id FROM sessions ORDER BY id').all()).toEqual([
      { id: 's1' },
      { id: 's2' },
      { id: 's4' },
    ])

    // 对账报告
    expect(report).toMatchObject({
      taskEvents: { source: 9, imported: 8, dropped: 1 },
      agents: { source: 2, imported: 1, dropped: 1 },
      sessions: { source: 4, imported: 3, dropped: 1 },
      stubRepos: ['ghost-repo'],
      attachments: { filesFound: 2, imported: 1, orphans: 1, missing: 0 },
    })
  })

  it('reports dead attachment references instead of failing the import', () => {
    source = createV5()
    seedV5(source)
    source
      .prepare(
        `INSERT INTO task_events(id,task_id,type,author_id,author_type,created_at,content) VALUES (10,'t3','comment','boss','human',39,'lost ![x](attachment://20260801/deadbeef-0000-7000-8000-000000000000.png)')`,
      )
      .run()
    target = createV6()

    const report = runV5Import({
      target,
      source,
      computerId: COMPUTER_ID,
      uploadsDirs: ['/uploads'],
      attachmentDir: '/attachments',
      now: NOW,
      fs: memoryFs({ '20260801/019ed118-5560-70ba-bf51-695eeca23abe.png': 100 }),
    })

    expect(report.attachments).toMatchObject({ missing: 1 })
    expect(report.attachments.missingRefs).toEqual([
      '20260801/deadbeef-0000-7000-8000-000000000000.png',
    ])
  })
})
