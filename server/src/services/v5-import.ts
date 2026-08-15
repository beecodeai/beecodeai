/**
 * v5 快照 → v6 Server 库的可复用导入核心。
 *
 * 设计约定（docs/proposals/beecodeai_509-v5-data-import.md）：
 * - 幂等：每次执行先清空 v6 业务表（保留 computers / __server_migrations）再全量导入；
 * - 源数据出现映射规则未覆盖的值时抛错终止，不静默转换或丢弃；
 * - stage_changed 事件与 external agent 按拍板丢弃，计入对账报告；
 * - 附件以引用驱动：被 tasks.description / taskEvents.content 引用且文件存在的建行并拷贝，
 *   死引用与孤儿文件计入报告不中断。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type Database from 'better-sqlite3'
import { parseAttachmentRef } from '../attachment-ref.js'
import { extractAttachmentRefs } from '../markdown-attachments.js'
import {
  buildAgentChanges,
  isImportableEventType,
  mapEndedReason,
  mapRepoType,
  normalizeEventAuthor,
  resolveWorkflowStage,
} from './v5-import-mapping.js'

export interface V5ImportFs {
  copyAttachment(from: string, to: string): void
  listUploadFiles(): Array<{ relativePath: string; absolutePath: string; sizeBytes: number }>
}

export interface V5ImportOptions {
  /** v6 Server 库（已迁移，含目标 computer 行） */
  target: Database.Database
  /** v5 快照库（建议 readonly 打开） */
  source: Database.Database
  /** agents / sessions / local_path repos 挂载的 computer id */
  computerId: string
  /** uploads 根目录（按序查找，v5 优先、v4 兜底恢复 v4→v5 导入未跟随的文件） */
  uploadsDirs: string[]
  /** v6 附件根目录 */
  attachmentDir: string
  /** active session 终态化时间戳，默认当前时间 */
  now?: number
  /** 文件系统访问注入点（默认真实 fs） */
  fs?: V5ImportFs
}

interface TableCount {
  table: string
  source: number
  imported: number
  dropped: number
}

export interface V5ImportReport {
  tables: TableCount[]
  taskEvents: { source: number; imported: number; dropped: number }
  agents: { source: number; imported: number; dropped: number }
  sessions: { source: number; imported: number; dropped: number }
  /** v5 已删除 repo 但任务仍在：补建的 git 桩 repo id 列表 */
  stubRepos: string[]
  attachments: {
    filesFound: number
    imported: number
    orphans: number
    missing: number
    missingRefs: string[]
  }
}

const MEDIA_TYPES: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain',
  md: 'text/markdown',
  html: 'text/html',
  css: 'text/css',
  js: 'text/javascript',
  csv: 'text/csv',
  yaml: 'text/yaml',
  yml: 'text/yaml',
  py: 'text/x-python',
  ts: 'text/x-typescript',
  json: 'application/json',
  pdf: 'application/pdf',
  xml: 'application/xml',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
}

function mediaTypeFor(extension: string): string {
  return MEDIA_TYPES[extension] ?? 'application/octet-stream'
}

function createdAtFromDir(dateDir: string): number {
  const year = Number(dateDir.slice(0, 4))
  const month = Number(dateDir.slice(4, 6))
  const day = Number(dateDir.slice(6, 8))
  const at = Date.UTC(year, month - 1, day)
  if (Number.isNaN(at)) throw new Error(`Invalid attachment date directory: ${dateDir}`)
  return at
}

function defaultFs(uploadsDirs: string[]): V5ImportFs {
  return {
    copyAttachment(from: string, to: string) {
      mkdirSync(dirname(to), { recursive: true })
      copyFileSync(from, to)
    },
    listUploadFiles() {
      const files: Array<{ relativePath: string; absolutePath: string; sizeBytes: number }> = []
      const seen = new Set<string>()
      for (const uploadsDir of uploadsDirs) {
        if (!existsSync(uploadsDir)) continue
        for (const date of readdirSync(uploadsDir)) {
          const dateDir = join(uploadsDir, date)
          for (const name of readdirSync(dateDir)) {
            const relativePath = `${date}/${name}`
            if (seen.has(relativePath)) continue
            seen.add(relativePath)
            const absolutePath = join(dateDir, name)
            files.push({ relativePath, absolutePath, sizeBytes: statSync(absolutePath).size })
          }
        }
      }
      return files
    },
  }
}

type Row = Record<string, unknown>

function str(value: unknown): string {
  return String(value)
}

function nullableStr(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value)
}

function int(value: unknown): number {
  return Number(value)
}

function nullableInt(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value)
}

/** 清空 v6 业务表（FK 约束下子表先删），保留 computers 与 __server_migrations。 */
function clearBusinessTables(db: Database.Database): void {
  const order = [
    'taskEvents',
    'sessions',
    'agentMemories',
    'tasks',
    'agents',
    'attachments',
    'repos',
    'credentialFiles',
    'credentials',
    'modelProviders',
    'collections',
    'pullRequests',
  ]
  for (const table of order) db.exec(`DELETE FROM ${table}`)
}

/** 附件引用收集：按任务、事件顺序，每个 ref 归属首个引用它的任务。 */
function collectAttachmentRefs(source: Database.Database): Map<string, string> {
  const refs = new Map<string, string>()
  for (const task of source
    .prepare('SELECT id,description FROM tasks ORDER BY created_at,id')
    .iterate() as Iterable<Row>) {
    for (const ref of extractAttachmentRefs(str(task.description ?? '')))
      if (!refs.has(ref)) refs.set(ref, str(task.id))
  }
  for (const event of source
    .prepare('SELECT task_id,content FROM task_events WHERE content IS NOT NULL ORDER BY id')
    .iterate() as Iterable<Row>) {
    for (const ref of extractAttachmentRefs(str(event.content)))
      if (!refs.has(ref)) refs.set(ref, str(event.task_id))
  }
  return refs
}

function importAttachments(
  target: Database.Database,
  source: Database.Database,
  options: Required<Pick<V5ImportOptions, 'attachmentDir' | 'now'>> &
    Pick<V5ImportOptions, 'fs'> & { uploadsDirs: string[] },
): V5ImportReport['attachments'] {
  const refs = collectAttachmentRefs(source)
  const files = (options.fs ?? defaultFs(options.uploadsDirs)).listUploadFiles()
  const filesByRef = new Map(files.map((file) => [file.relativePath, file]))
  const copy = options.fs?.copyAttachment.bind(options.fs)
  const fallbackFs = defaultFs(options.uploadsDirs)
  const report: V5ImportReport['attachments'] = {
    filesFound: files.length,
    imported: 0,
    orphans: 0,
    missing: 0,
    missingRefs: [],
  }
  const insert = target.prepare(
    'INSERT INTO attachments(id,taskId,filename,extension,mediaType,sizeBytes,createdAt) VALUES(?,?,?,?,?,?,?)',
  )
  for (const [ref, taskId] of refs) {
    const file = filesByRef.get(ref)
    if (!file) {
      report.missing += 1
      report.missingRefs.push(ref)
      continue
    }
    let location: { date: string; id: string; extension: string }
    try {
      location = parseAttachmentRef(ref)
    } catch {
      report.missing += 1
      report.missingRefs.push(ref)
      continue
    }
    const filename = `${location.id}.${location.extension}`
    insert.run(
      location.id,
      taskId,
      filename,
      location.extension,
      mediaTypeFor(location.extension),
      file.sizeBytes,
      createdAtFromDir(location.date),
    )
    const destination = join(options.attachmentDir, ref)
    if (copy) copy(file.absolutePath, destination)
    else fallbackFs.copyAttachment(file.absolutePath, destination)
    report.imported += 1
  }
  for (const file of files) if (!refs.has(file.relativePath)) report.orphans += 1
  return report
}

export function runV5Import(options: V5ImportOptions): V5ImportReport {
  const { target, source, computerId } = options
  const now = options.now ?? Date.now()
  const tables: TableCount[] = []
  const count = (table: string) =>
    (source.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n

  const computer = target.prepare('SELECT id FROM computers WHERE id=?').get(computerId)
  if (!computer) throw new Error(`Target computer not found: ${computerId}`)

  const report: V5ImportReport = {
    tables,
    taskEvents: { source: 0, imported: 0, dropped: 0 },
    agents: { source: 0, imported: 0, dropped: 0 },
    sessions: { source: 0, imported: 0, dropped: 0 },
    stubRepos: [],
    attachments: { filesFound: 0, imported: 0, orphans: 0, missing: 0, missingRefs: [] },
  }

  target.pragma('foreign_keys = ON')
  const run = target.transaction(() => {
    clearBusinessTables(target)

    // modelProviders
    {
      const table = 'modelProviders'
      const sourceCount = count('model_providers')
      const insert = target.prepare(
        'INSERT INTO modelProviders(id,env,"order",createdAt,updatedAt) VALUES(?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM model_providers ORDER BY created_at,id')
        .iterate() as Iterable<Row>)
        insert.run(
          str(row.id),
          str(row.env ?? '{}'),
          nullableInt(row.order),
          int(row.created_at),
          int(row.updated_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // credentials
    {
      const table = 'credentials'
      const sourceCount = count('credentials')
      const insert = target.prepare(
        'INSERT INTO credentials(id,name,description,instructions,envText,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM credentials ORDER BY created_at,id')
        .iterate() as Iterable<Row>)
        insert.run(
          str(row.id),
          str(row.name ?? ''),
          str(row.description ?? ''),
          str(row.instructions ?? ''),
          str(row.env_text ?? ''),
          int(row.created_at),
          int(row.updated_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // credentialFiles
    {
      const table = 'credentialFiles'
      const sourceCount = count('credential_files')
      const insert = target.prepare(
        'INSERT INTO credentialFiles(id,credentialId,name,content,contentEncoding,sizeBytes,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM credential_files ORDER BY id')
        .iterate() as Iterable<Row>)
        insert.run(
          int(row.id),
          str(row.credential_id),
          str(row.name),
          str(row.content),
          str(row.content_encoding),
          int(row.size_bytes),
          int(row.created_at),
          int(row.updated_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // repos
    {
      const table = 'repos'
      const sourceCount = count('repos')
      const insert = target.prepare(
        'INSERT INTO repos(id,repoType,computerId,gitUrl,branch,localPath,description,subdirectory,allowInitScript,initSh,workdirCacheJson,credentialIds,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      let imported = 0
      for (const row of source
        .prepare('SELECT * FROM repos ORDER BY created_at,id')
        .iterate() as Iterable<Row>) {
        const repoType = mapRepoType(str(row.repo_type))
        const repoComputerId = repoType === 'local_path' ? computerId : null
        insert.run(
          str(row.id),
          repoType,
          repoComputerId,
          nullableStr(row.git_url),
          nullableStr(row.branch),
          nullableStr(row.local_path),
          nullableStr(row.description),
          nullableStr(row.subdirectory),
          int(row.allow_init_script ?? 0),
          nullableStr(row.init_sh),
          nullableStr(row.workdir_cache_json),
          str(row.credential_ids ?? '[]'),
          int(row.created_at),
          int(row.updated_at),
        )
        imported += 1
      }
      // v5 历史上删除 repo 不清任务：为仍被任务引用的缺失 repo 补建 git 桩（无 remote）
      const missingRepoIds = (
        source
          .prepare(
            'SELECT DISTINCT repo_id AS id FROM tasks WHERE repo_id NOT IN (SELECT id FROM repos)',
          )
          .all() as Array<{ id: string }>
      ).map((row) => row.id)
      for (const repoId of missingRepoIds.sort()) {
        const earliest = (
          source.prepare('SELECT MIN(created_at) AS at FROM tasks WHERE repo_id=?').get(repoId) as {
            at: number
          }
        ).at
        insert.run(
          repoId,
          'git',
          null,
          null,
          null,
          null,
          null,
          null,
          0,
          null,
          null,
          '[]',
          earliest,
          earliest,
        )
        report.stubRepos.push(repoId)
      }
      tables.push({ table, source: sourceCount, imported, dropped: sourceCount - imported })
    }

    // agents（external runtime 丢弃）
    {
      const sourceCount = count('agents')
      const insert = target.prepare(
        'INSERT INTO agents(id,computerId,displayName,description,providerId,runtimeType,builtinModel,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      let imported = 0
      for (const row of source
        .prepare('SELECT * FROM agents ORDER BY created_at,id')
        .iterate() as Iterable<Row>) {
        if (str(row.runtime_type) === 'external') continue
        insert.run(
          str(row.id),
          computerId,
          str(row.display_name ?? ''),
          str(row.description ?? ''),
          row.provider_id === '' || row.provider_id === null ? null : str(row.provider_id),
          str(row.runtime_type),
          str(row.builtin_model ?? ''),
          nullableInt(row.order),
          int(row.created_at),
          int(row.updated_at),
        )
        imported += 1
      }
      report.agents = { source: sourceCount, imported, dropped: sourceCount - imported }
    }

    // agentMemories
    {
      const table = 'agentMemories'
      const sourceCount = count('agent_memories')
      const insert = target.prepare(
        'INSERT INTO agentMemories(id,agentId,content,maintainedBy,createdTaskId,lastUsedTaskId,lastActivatedAt,createdAt,updatedAt,deletedAt) VALUES(?,?,?,?,?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM agent_memories ORDER BY id')
        .iterate() as Iterable<Row>)
        insert.run(
          int(row.id),
          str(row.agent_id),
          str(row.content),
          str(row.maintained_by),
          nullableStr(row.created_task_id),
          nullableStr(row.last_used_task_id),
          int(row.last_activated_at),
          int(row.created_at),
          int(row.updated_at),
          nullableInt(row.deleted_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // tasks
    {
      const table = 'tasks'
      const sourceCount = count('tasks')
      const insert = target.prepare(
        'INSERT INTO tasks(id,num,repoId,title,description,status,agentIds,pausedAgentIds,executorAgentId,reviewerAgentId,lastEventId,relatedIds,createdAt,updatedAt,closedAt,isRecurring,recurrenceRule,dtstart,lastTriggeredAt,recurringAgentIds,nextRunAt,workflowStage,privilegedMode,credentialIds,referencedRepoIds,autoFollowUpEnabled,autoFollowUpLastActivityAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM tasks ORDER BY created_at,id')
        .iterate() as Iterable<Row>) {
        const workflowStage = resolveWorkflowStage(
          nullableStr(row.workflow_stage),
          nullableStr(row.stage),
          str(row.status),
        )
        insert.run(
          str(row.id),
          int(row.num),
          str(row.repo_id),
          str(row.title),
          str(row.description ?? ''),
          str(row.status),
          str(row.agent_ids ?? '[]'),
          str(row.paused_agent_ids ?? '[]'),
          nullableStr(row.executor_agent_id),
          nullableStr(row.reviewer_agent_id),
          nullableInt(row.last_event_id),
          str(row.related_ids ?? '[]'),
          int(row.created_at),
          int(row.updated_at),
          nullableInt(row.closed_at),
          int(row.is_recurring ?? 0),
          nullableStr(row.recurrence_rule),
          nullableInt(row.dtstart),
          nullableInt(row.last_triggered_at),
          str(row.recurring_agent_ids ?? '[]'),
          nullableInt(row.next_run_at),
          workflowStage,
          int(row.privileged_mode ?? 0),
          str(row.credential_ids ?? '[]'),
          str(row.referenced_repo_ids ?? '[]'),
          int(row.auto_follow_up_enabled ?? 0),
          nullableInt(row.auto_follow_up_last_activity_at),
        )
      }
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // taskEvents（stage_changed 丢弃；author 修整；agentChanges 合成）
    {
      const sourceCount = count('task_events')
      const insert = target.prepare(
        'INSERT INTO taskEvents(id,taskId,type,authorId,authorType,authorTaskId,createdAt,content,agentChanges,relatedTaskId,workflowAction,oldStage,newStage) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      let imported = 0
      for (const row of source
        .prepare('SELECT * FROM task_events ORDER BY id')
        .iterate() as Iterable<Row>) {
        const type = str(row.type)
        if (!isImportableEventType(type)) continue
        const author = normalizeEventAuthor(
          str(row.author_type),
          nullableStr(row.author_id),
          nullableStr(row.author_task_id),
          str(row.task_id),
        )
        const agentChanges =
          type === 'agents_updated'
            ? buildAgentChanges(
                nullableStr(row.changes_json),
                nullableStr(row.agents_added),
                nullableStr(row.agents_removed),
                nullableStr(row.agents_paused),
              )
            : null
        const relatedTaskId = type === 'tasks_linked' ? nullableStr(row.related_task_id) : null
        const workflowAction = type === 'workflow_action' ? nullableStr(row.workflow_action) : null
        const oldStage = type === 'workflow_action' ? nullableStr(row.old_stage) : null
        const newStage = type === 'workflow_action' ? nullableStr(row.new_stage) : null
        insert.run(
          int(row.id),
          str(row.task_id),
          type,
          author.authorId,
          str(row.author_type),
          author.authorTaskId,
          int(row.created_at),
          nullableStr(row.content),
          agentChanges,
          relatedTaskId,
          workflowAction,
          oldStage,
          newStage,
        )
        imported += 1
      }
      report.taskEvents = { source: sourceCount, imported, dropped: sourceCount - imported }
    }

    // sessions（全部终态化为 ended；引用不存在 agent/task 的孤儿跳过并计数）
    {
      const sourceCount = count('sessions')
      const insert = target.prepare(
        "INSERT INTO sessions(id,taskId,agentId,computerId,desiredState,desiredReason,lastStatus,lastStatusAt,createdAt,updatedAt,desiredEndedAt) VALUES(?,?,?,?,'ended',?,?,?,?,?,?)",
      )
      const taskExists = target.prepare('SELECT 1 FROM tasks WHERE id=?')
      const agentExists = target.prepare('SELECT 1 FROM agents WHERE id=?')
      let imported = 0
      for (const row of source
        .prepare('SELECT * FROM sessions ORDER BY created_at,id')
        .iterate() as Iterable<Row>) {
        const taskId = str(row.task_id)
        const agentId = str(row.agent_id)
        if (!taskExists.get(taskId) || !agentExists.get(agentId)) continue
        const endedAt = nullableInt(row.ended_at) ?? now
        const rawReason = nullableStr(row.ended_reason)
        const reason = mapEndedReason(rawReason) ?? 'abandon'
        const lastStatus = rawReason === 'failed' ? 'failed' : 'ended'
        insert.run(
          str(row.id),
          taskId,
          agentId,
          computerId,
          reason,
          lastStatus,
          endedAt,
          int(row.created_at),
          endedAt,
          endedAt,
        )
        imported += 1
      }
      report.sessions = { source: sourceCount, imported, dropped: sourceCount - imported }
    }

    // collections
    {
      const table = 'collections'
      const sourceCount = count('collections')
      const insert = target.prepare(
        'INSERT INTO collections(id,name,repoIds,"order",createdAt,updatedAt) VALUES(?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM collections ORDER BY id')
        .iterate() as Iterable<Row>)
        insert.run(
          int(row.id),
          str(row.name),
          str(row.repo_ids ?? '[]'),
          int(row.order ?? 0),
          int(row.created_at),
          int(row.updated_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // pullRequests
    {
      const table = 'pullRequests'
      const sourceCount = count('pull_requests')
      const insert = target.prepare(
        'INSERT INTO pullRequests(id,canonicalUrl,platform,host,repositoryPath,number,title,state,author,isDraft,headLabel,baseLabel,mergeState,platformUpdatedAt,createdAt,lastRefreshedAt) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      )
      for (const row of source
        .prepare('SELECT * FROM pull_requests ORDER BY id')
        .iterate() as Iterable<Row>)
        insert.run(
          int(row.id),
          str(row.canonical_url),
          str(row.platform),
          str(row.host),
          str(row.repository_path),
          int(row.number),
          str(row.title),
          str(row.state),
          nullableStr(row.author),
          int(row.is_draft ?? 0),
          str(row.head_label),
          str(row.base_label),
          str(row.merge_state),
          int(row.platform_updated_at),
          int(row.created_at),
          int(row.last_refreshed_at),
        )
      tables.push({ table, source: sourceCount, imported: sourceCount, dropped: 0 })
    }

    // attachments（引用驱动，含文件拷贝）
    report.attachments = importAttachments(target, source, {
      ...options,
      now,
      attachmentDir: options.attachmentDir,
    })
  })
  run()

  const violations = target.pragma('foreign_key_check') as unknown[]
  if (violations.length > 0)
    throw new Error(`Foreign key violations after import: ${JSON.stringify(violations)}`)
  return report
}
