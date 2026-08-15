import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { runCommand, serverRoot } from './environment.mjs'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const unique = (prefix) => `${prefix}-${process.pid}-${Date.now().toString(36)}`

function database(path, packageRoot = serverRoot, options) {
  const requireFromPackage = createRequire(join(packageRoot, 'package.json'))
  const Database = requireFromPackage('better-sqlite3')
  return new Database(path, options)
}

async function waitFor(label, operation, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try { return await operation() } catch (error) { last = error }
    await delay(25)
  }
  throw new Error(`${label} timed out: ${last instanceof Error ? last.message : last}`)
}

async function exists(path) {
  try { await stat(path); return true } catch (error) { if (error?.code === 'ENOENT') return false; throw error }
}

function centerCounts(env, taskId) {
  const db = database(join(env.root, 'server.db'), serverRoot, { readonly: true })
  try {
    return {
      tasks: db.prepare('SELECT COUNT(*) n FROM tasks WHERE id=?').get(taskId).n,
      events: db.prepare('SELECT COUNT(*) n FROM taskEvents WHERE taskId=?').get(taskId).n,
      sessions: db.prepare('SELECT COUNT(*) n FROM sessions WHERE taskId=?').get(taskId).n,
      attachments: db.prepare('SELECT COUNT(*) n FROM attachments WHERE taskId=?').get(taskId).n,
    }
  } finally { db.close() }
}

export function checkpoint(env, sessionId) {
  assert.equal(typeof env.daemonDbPath, 'string', 'daemonDbPath is required')
  const db = database(env.daemonDbPath, serverRoot, { readonly: true })
  try { return db.prepare('SELECT sessionId,runtimeSessionId,lastConsumedEventId FROM sessionCheckpoints WHERE sessionId=?').get(sessionId) }
  finally { db.close() }
}


function cleanerFailures(env, taskId) {
  return Buffer.concat(env.server.acceptanceLog ?? []).toString('utf8').split(/\r?\n/)
    .filter(Boolean)
    .flatMap((line) => { try { return [JSON.parse(line)] } catch { return [] } })
    .filter((entry) => entry.component === 'cleaner' && entry.taskId === taskId && entry.phase === 'remote')
}

async function prepareGitOrigin(env, prefix) {
  const origin = join(env.root, 'artifacts', `${prefix}-origin`)
  await mkdir(origin)
  await runCommand('git', ['init', '--initial-branch=main'], { cwd: origin, label: 'cleaner git init' })
  await writeFile(join(origin, 'README.md'), 'ST6 cleaner acceptance\n')
  await runCommand('git', ['add', 'README.md'], { cwd: origin, label: 'cleaner git add' })
  await runCommand('git', ['-c', 'user.name=ST6', '-c', 'user.email=st6@example.invalid', 'commit', '-m', 'fixture'], { cwd: origin, label: 'cleaner git commit' })
  return origin
}

async function createPreparedTask(env, { repoId, agentId, title }) {
  const { rpc } = env
  const task = (await rpc('task/create', { repoId, title })).body
  await rpc('task/updateAgents', { id: task.id, changes: [{ action: 'assign_agent', agentId }] })
  const session = await waitFor(`${title} session preparation`, async () => {
    const items = (await rpc('session/list', { taskId: task.id, agentId })).body.items
    assert.equal(items.length, 1)
    assert(['idle', 'turn_running'].includes(items[0].lastStatus), `status=${items[0].lastStatus}`)
    return items[0]
  })
  const workdir = join(env.root, 'daemon', 'tasks', task.id, 'workdirs', agentId)
  const store = join(env.root, 'daemon', 'tasks', task.id, 'sessions', `${session.id}.sqlite`)
  await waitFor(`${title} local assets`, async () => {
    assert.equal(await exists(workdir), true)
    assert.equal(await exists(store), true)
    assert(checkpoint(env, session.id))
  })
  return { task, session, workdir, store }
}

export async function scenario6(env) {
  const { rpc, serverUrl } = env
  const started = Date.now()
  const prefix = unique('st6-cleaner')
  const origin = await prepareGitOrigin(env, prefix)
  const repoId = `${prefix}-repo`
  const agentId = `${prefix}-agent`
  await rpc('repo/create', { id: repoId, repoType: 'git', gitUrl: origin, branch: 'main' })
  await rpc('agent/create', { id: agentId, computerId: env.computerId, runtimeType: 'codebuddy' })

  const target = await createPreparedTask(env, { repoId, agentId, title: `${prefix} target` })
  const preserved = await createPreparedTask(env, { repoId, agentId, title: `${prefix} preserved` })
  const targetBytes = Buffer.from('cleaner-target-bytes')
  const targetForm = new FormData()
  targetForm.set('taskId', target.task.id)
  targetForm.set('file', new File([targetBytes], 'cleaner-target.txt', { type: 'text/plain' }))
  const targetAttachment = await (await fetch(`${serverUrl}/api/attachment/upload`, { method: 'POST', body: targetForm })).json()
  const targetRef = String(targetAttachment.attachmentRef).replace(/^attachment:\/\//, '')
  const targetPath = join(env.root, 'attachments', targetRef)

  const keepForm = new FormData()
  keepForm.set('taskId', preserved.task.id)
  keepForm.set('file', new File([Buffer.from('keep')], 'keep.txt', { type: 'text/plain' }))
  const keepAttachment = await (await fetch(`${serverUrl}/api/attachment/upload`, { method: 'POST', body: keepForm })).json()
  const keepPath = join(env.root, 'attachments', String(keepAttachment.attachmentRef).replace(/^attachment:\/\//, ''))

  const orphanDir = join(env.root, 'attachments', 'orphan')
  await mkdir(orphanDir)
  const orphan = join(orphanDir, 'unreferenced.bin')
  const temporary = join(orphanDir, 'upload.tmp')
  await writeFile(orphan, 'orphan')
  await writeFile(temporary, 'temporary')
  await waitFor('orphan scan', async () => {
    assert.equal(await exists(orphan), false)
    assert.equal(await exists(temporary), false)
    assert.equal(await exists(keepPath), true)
  })

  const checkpointBefore = checkpoint(env, target.session.id)
  assert(checkpointBefore)
  await env.stopDaemon()
  await rpc('task/close', { id: target.task.id })
  const remoteFailure = await waitFor('cleaner remote failure', async () => {
    const failures = cleanerFailures(env, target.task.id)
    assert.equal(failures.length, 1)
    assert.equal(failures[0].code, 'ComputerOffline')
    assert.equal(failures[0].message, 'Daemon is unreachable')
    return failures[0]
  })
  const retained = centerCounts(env, target.task.id)
  assert.deepEqual(retained, { tasks: 1, events: 3, sessions: 1, attachments: 1 })
  assert.deepEqual(await readFile(targetPath), targetBytes)
  assert.equal(await exists(target.workdir), true)
  assert.equal(await exists(target.store), true)
  assert.deepEqual(checkpoint(env, target.session.id), checkpointBefore)
  assert.equal(await exists(preserved.workdir), true)
  assert.equal(await exists(preserved.store), true)
  const preservedCheckpoint = checkpoint(env, preserved.session.id)
  assert(preservedCheckpoint)

  await env.startDaemon()
  assert.equal(cleanerFailures(env, target.task.id).length, 1)
  await waitFor('cleaner successful retry', async () => {
    assert.deepEqual(centerCounts(env, target.task.id), { tasks: 0, events: 0, sessions: 0, attachments: 0 })
    assert.equal(await exists(targetPath), false)
    assert.equal(await exists(target.workdir), false)
    assert.equal(await exists(target.store), false)
  })
  assert.deepEqual(checkpoint(env, target.session.id), checkpointBefore)
  assert.deepEqual(centerCounts(env, preserved.task.id), { tasks: 1, events: 2, sessions: 1, attachments: 1 })
  assert.equal(await exists(keepPath), true)
  assert.equal(await exists(preserved.workdir), true)
  assert.equal(await exists(preserved.store), true)
  assert.deepEqual(checkpoint(env, preserved.session.id), preservedCheckpoint)

  const successfulState = centerCounts(env, target.task.id)
  await delay(350)
  assert.deepEqual(centerCounts(env, target.task.id), successfulState)
  await env.restartServer()
  await delay(250)
  assert.deepEqual(centerCounts(env, target.task.id), successfulState)
  assert.equal(await exists(keepPath), true)

  return {
    id: 6,
    name: 'cleaner real Daemon cleanup',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'real Server Cleaner → offline/online real Daemon cleanup → central DB/filesystem',
    assertions: [
      'offline Daemon caused remote-phase failure while central rows, attachment bytes, checkpoint, workdir and message store stayed intact',
      'same Daemon root restarted and the next tick deleted target local assets and central facts',
      'checkpoint durability and an unrelated Task attachment/workdir/message store were preserved',
      'orphan and .tmp bytes were removed and repeated/restarted ticks were idempotent',
    ],
    evidence: {
      taskId: target.task.id,
      sessionId: target.session.id,
      retainedAfterFailure: retained,
      remoteFailure: { code: remoteFailure.code, message: remoteFailure.message, cleanupAttempts: 1 },
      checkpointBefore,
      checkpointAfterSuccess: checkpoint(env, target.session.id),
      successfulState,
      preservedTaskId: preserved.task.id,
      preservedSessionId: preserved.session.id,
      orphanRemoved: true,
      temporaryRemoved: true,
    },
    cleanup: { ok: true },
  }
}
