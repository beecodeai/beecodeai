import Database from 'better-sqlite3'
import { afterEach, describe, expect, it } from 'vitest'
import { emptyRows, type ImportContext } from '../../scripts/v5/import-types.js'
import { buildWorkRows } from '../../scripts/v5/import-work.js'
import { V5_SCHEMA } from '../fixtures/v5-schema.js'

let source: Database.Database | undefined

afterEach(() => source?.close())

describe('V5 work import', () => {
  it('turns propose into a comment and rewrites proposed stages without losing comment facts', () => {
    source = new Database(':memory:')
    source.exec(V5_SCHEMA)
    source
      .prepare(
        `INSERT INTO tasks(
          id,num,repo_id,title,status,agent_ids,last_event_id,related_ids,created_at,updated_at,
          is_recurring,recurring_agent_ids,paused_agent_ids,description,referenced_repo_ids,
          workflow_stage,privileged_mode,credential_ids,auto_follow_up_enabled
        ) VALUES ('task',1,'repo','Task','open','["agent"]',2,'[]',10,20,0,'[]','[]','',
          '[]','proposed',0,'[]',0)`,
      )
      .run()
    source
      .prepare(
        `INSERT INTO task_events(
          id,task_id,type,author_id,author_type,created_at,content,old_stage,new_stage,
          author_task_id,workflow_action
        ) VALUES
          (1,'task','workflow_action','agent','agent',11,
            '[proposal](attachment://20260826/proposal.md)','discussing','proposed','task','propose'),
          (2,'task','workflow_action',NULL,'human',12,'approved','proposed','developing',NULL,
            'approve-proposal')`,
      )
      .run()

    const rows = emptyRows()
    const context = {
      source,
      maps: {
        agents: new Map([['agent', 7]]),
        deadAuthors: new Map(),
        tasks: new Map([['task', 9]]),
        repos: new Map([['repo', 3]]),
        credentials: new Map(),
        sessions: new Map(),
      },
      report: {
        tables: [],
        taskEvents: { source: 0, imported: 0, dropped: 0 },
        sessions: { source: 0, imported: 0, dropped: 0 },
        deadAuthors: [],
        droppedCredentialRefs: [],
        droppedAgentChanges: 0,
        mentions: { rewritten: 0, keptUnmapped: 0 },
      },
      computerId: 1,
      now: 30,
    } as unknown as ImportContext

    buildWorkRows(context, rows)

    expect(rows.tasks[0]?.workflowStage).toBe('discussing')
    expect(rows.taskEvents).toEqual([
      expect.objectContaining({
        id: 1,
        taskId: 9,
        type: 'comment',
        authorId: 7,
        authorType: 'agent',
        authorTaskId: 9,
        createdAt: 11,
        content: '[proposal](mention://attachment/20260826/proposal.md)',
        workflowAction: null,
        oldStage: null,
        newStage: null,
      }),
      expect.objectContaining({
        id: 2,
        taskId: 9,
        type: 'workflow_action',
        authorId: null,
        authorType: 'human',
        authorTaskId: null,
        createdAt: 12,
        content: 'approved',
        workflowAction: 'approve-proposal',
        oldStage: 'discussing',
        newStage: 'developing',
      }),
    ])
  })
})
