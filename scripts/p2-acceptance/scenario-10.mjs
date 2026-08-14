import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { serverRoot } from './environment.mjs'

const rawRef = (value) => String(value).replace(/^attachment:\/\//, '')
const unique = (prefix) => `${prefix}-${process.pid}-${Date.now().toString(36)}`


function targetInventory(env, repoId) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'), { readonly: true })
  try {
    return {
      tasks: db.prepare('SELECT COUNT(*) n FROM tasks WHERE repoId=?').get(repoId).n,
      attachments: db.prepare('SELECT COUNT(*) n FROM attachments a JOIN tasks t ON t.id=a.taskId WHERE t.repoId=?').get(repoId).n,
      sessions: db.prepare('SELECT COUNT(*) n FROM sessions s JOIN tasks t ON t.id=s.taskId WHERE t.repoId=?').get(repoId).n,
    }
  } finally { db.close() }
}

async function rejectedCopy(env, params, expectedCode) {
  const { rpc } = env
  const before = targetInventory(env, params.targetRepoId)
  const response = await rpc('task/copy', params, { expectedCode })
  const after = targetInventory(env, params.targetRepoId)
  assert.deepEqual(after, before)
  return { code: response.body.code, before, after }
}

async function download(serverUrl, ref) {
  const response = await fetch(`${serverUrl}/api/attachment/download?${new URLSearchParams({ ref })}`)
  assert.equal(response.status, 200)
  return {
    bytes: Buffer.from(await response.arrayBuffer()),
    filename: response.headers.get('x-attachment-filename'),
    mediaType: response.headers.get('x-attachment-media-type'),
    size: Number(response.headers.get('content-length')),
  }
}

export async function scenario10(env) {
  const { rpc, serverUrl } = env
  const started = Date.now()
  const prefix = unique('st6-copy')
  const sourceRepo = `${prefix}-source`
  const targetRepo = `${prefix}-target`
  const referencedRepo = `${prefix}-referenced`
  const credentialId = `${prefix}-credential`
  const otherComputer = (await rpc('computer/create', { displayName: `${prefix} other` })).body.computerId
  const localPath = join(env.root, 'local-repo')
  await mkdir(localPath)

  await rpc('credential/create', { id: credentialId, name: 'ST6 copy credential', envText: 'ST6_TOKEN=value' })
  await rpc('repo/create', { id: sourceRepo, repoType: 'git', gitUrl: `https://example.invalid/${sourceRepo}.git`, credentialIds: [credentialId] })
  await rpc('repo/create', { id: targetRepo, repoType: 'git', gitUrl: `https://example.invalid/${targetRepo}.git` })
  await rpc('repo/create', { id: referencedRepo, repoType: 'git', gitUrl: `https://example.invalid/${referencedRepo}.git` })

  const sourceTask = (await rpc('task/create', { repoId: sourceRepo, title: `${prefix} source task` })).body
  const sourceBytes = Buffer.from([0, 255, 1, 2, 3, 42, 99])
  const form = new FormData()
  form.set('taskId', sourceTask.id)
  form.set('file', new File([sourceBytes], 'st6-copy.bin', { type: 'application/octet-stream' }))
  const uploadedResponse = await fetch(`${serverUrl}/api/attachment/upload`, { method: 'POST', body: form })
  assert.equal(uploadedResponse.status, 200)
  const sourceAttachment = await uploadedResponse.json()
  const sourceRef = String(sourceAttachment.attachmentRef)
  const content = `![copy-image](${sourceRef})\n[file](${sourceRef})`
  await rpc('comment/create', { taskId: sourceTask.id, content, attachmentRefs: [rawRef(sourceRef)] })

  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'))
  try {
    db.prepare('UPDATE tasks SET credentialIds=?,referencedRepoIds=? WHERE id=?').run(
      JSON.stringify([credentialId]), JSON.stringify([referencedRepo]), sourceTask.id,
    )
  } finally {
    db.close()
  }

  const copied = (await rpc('task/copy', { id: sourceTask.id, targetRepoId: targetRepo })).body
  const sourceAfter = (await rpc('task/get', { id: sourceTask.id })).body
  const targetAfter = (await rpc('task/get', { id: copied.id })).body
  assert.equal(sourceAfter.status, 'closed')
  assert.equal(targetAfter.status, 'open')
  assert.deepEqual(sourceAfter.relatedIds, [copied.id])
  assert.deepEqual(targetAfter.relatedIds, [sourceTask.id])
  assert.deepEqual(targetAfter.credentialIds, [])
  assert.deepEqual(targetAfter.referencedRepoIds, [])

  const targetEvents = (await rpc('task/getEvents', { taskId: copied.id, limit: 500 })).body.items
  const copiedComment = targetEvents.find((event) => event.type === 'comment' && String(event.content).includes('copy-image'))
  assert(copiedComment)
  assert(!String(copiedComment.content).includes(sourceRef))
  const targetRef = String(copiedComment.content).match(/attachment:\/\/[A-Za-z0-9._/-]+/)?.[0]
  assert(targetRef)
  assert.notEqual(targetRef, sourceRef)
  const targetAttachment = (await rpc('attachment/get', {
    id: dbAttachmentId(env, rawRef(targetRef)),
  })).body
  assert.notEqual(targetAttachment.id, sourceAttachment.id)
  assert.equal(targetAttachment.filename, sourceAttachment.filename)
  assert.equal(targetAttachment.mediaType, sourceAttachment.mediaType)
  assert.equal(targetAttachment.sizeBytes, sourceAttachment.sizeBytes)
  const targetDownload = await download(serverUrl, targetRef)
  assert.deepEqual(targetDownload.bytes, sourceBytes)
  assert.equal(targetDownload.filename, sourceAttachment.filename)
  assert.equal(targetDownload.mediaType, sourceAttachment.mediaType)
  assert.equal(targetDownload.size, sourceAttachment.sizeBytes)
  await rm(join(env.root, 'attachments', rawRef(sourceRef)))
  assert.deepEqual((await download(serverUrl, targetRef)).bytes, sourceBytes)

  const copyFailures = []
  copyFailures.push(await rejectedCopy(env, { id: copied.id, targetRepoId: targetRepo }, 'InvalidParams'))

  const recurring = (await rpc('task/create', {
    repoId: sourceRepo, title: `${prefix} recurring`, isRecurring: true,
    recurrenceRule: 'FREQ=DAILY', dtstart: Date.now() + 86_400_000,
  })).body
  copyFailures.push(await rejectedCopy(env, { id: recurring.id, targetRepoId: targetRepo }, 'InvalidParams'))

  const sameComputerAgent = `${prefix}-same-agent`
  await rpc('agent/create', { id: sameComputerAgent, computerId: env.computerId, runtimeType: 'codebuddy' })
  const active = (await rpc('task/create', { repoId: sourceRepo, title: `${prefix} active` })).body
  await rpc('task/updateAgents', { id: active.id, changes: [{ action: 'assign_agent', agentId: sameComputerAgent }] })
  copyFailures.push(await rejectedCopy(env, { id: active.id, targetRepoId: targetRepo }, 'ObjectInUse'))

  const notReady = (await rpc('task/create', { repoId: sourceRepo, title: `${prefix} not-ready` })).body
  const pendingForm = new FormData()
  pendingForm.set('taskId', notReady.id)
  pendingForm.set('file', new File([Buffer.from('pending')], 'pending.bin'))
  const pendingAttachment = await (await fetch(`${serverUrl}/api/attachment/upload`, { method: 'POST', body: pendingForm })).json()
  await rpc('comment/create', { taskId: notReady.id, content: `[pending](${pendingAttachment.attachmentRef})`, attachmentRefs: [rawRef(pendingAttachment.attachmentRef)] })
  const db2 = new Database(join(env.root, 'server.db'))
  try {
    db2.prepare("UPDATE attachments SET status='uploading' WHERE id=?").run(pendingAttachment.id)
  } finally { db2.close() }
  copyFailures.push(await rejectedCopy(env, { id: notReady.id, targetRepoId: targetRepo }, 'AttachmentNotReady'))

  const repoCredentialBlocked = await rpc('credential/delete', { id: credentialId }, { expectedCode: 'ObjectInUse' })
  await rpc('repo/update', { id: sourceRepo, credentialIds: [] })
  const taskCredentialBlocked = await rpc('credential/delete', { id: credentialId }, { expectedCode: 'ObjectInUse' })
  const db3 = new Database(join(env.root, 'server.db'))
  try { db3.prepare('UPDATE tasks SET credentialIds=? WHERE id=?').run('[]', sourceTask.id) } finally { db3.close() }
  const credentialDeleted = await rpc('credential/delete', { id: credentialId })
  assert.equal(credentialDeleted.body.deleted, true)

  const localRepo = `${prefix}-local`
  const otherAgent = `${prefix}-other-agent`
  await rpc('repo/create', { id: localRepo, repoType: 'local_path', computerId: env.computerId, localPath })
  await rpc('agent/create', { id: otherAgent, computerId: otherComputer, runtimeType: 'codebuddy' })
  const localTask = (await rpc('task/create', { repoId: localRepo, title: `${prefix} local` })).body
  const mismatch = await rpc('task/updateAgents', { id: localTask.id, changes: [{ action: 'assign_agent', agentId: otherAgent }] }, { expectedCode: 'RepoComputerMismatch' })
  assert.equal(mismatch.status, 409)
  assert.deepEqual((await rpc('task/get', { id: localTask.id })).body.agentIds, [])
  const localAssigned = (await rpc('task/updateAgents', { id: localTask.id, changes: [{ action: 'assign_agent', agentId: sameComputerAgent }] })).body
  assert.deepEqual(localAssigned.agentIds, [sameComputerAgent])
  const localSessions = (await rpc('session/list', { taskId: localTask.id, agentId: sameComputerAgent })).body.items
  assert.equal(localSessions.length, 1)
  assert.equal(localSessions[0].computerId, env.computerId)

  return {
    id: 10,
    name: 'task copy / referenced repo / credential / localPath',
    ok: true,
    durationMs: Date.now() - started,
    productPath: 'real Server CRUD/copy + attachment filesystem + real Daemon session planning',
    assertions: [
      'copy closed source, created linked target and rewrote attachment references to independent byte-identical storage',
      'same repo, recurring, active Session and not-ready attachment failures were atomic',
      'Repo and Task credential references both protected deletion until every reference was removed',
      'localPath rejected the other Computer and established the same-Computer Session',
    ],
    evidence: {
      sourceTaskId: sourceTask.id, targetTaskId: copied.id,
      sourceAttachmentId: sourceAttachment.id, targetAttachmentId: targetAttachment.id,
      sourceRef, targetRef, copiedBytes: targetDownload.size,
      sourceSha256: createHash('sha256').update(sourceBytes).digest('hex'),
      targetSha256: createHash('sha256').update(targetDownload.bytes).digest('hex'),
      copyFailures,
      credentialDeletion: {
        repoReferenceCode: repoCredentialBlocked.body.code,
        taskReferenceCode: taskCredentialBlocked.body.code,
        deletedAfterAllReferencesRemoved: credentialDeleted.body.deleted,
      },
      localTaskId: localTask.id, sameComputerSessionId: localSessions[0].id,
      localRepoComputerId: env.computerId, sameComputerSessionComputerId: localSessions[0].computerId,
      otherComputerId: otherComputer, mismatchCode: mismatch.body.code,
    },
    cleanup: { ok: true },
  }
}

function dbAttachmentId(env, contentRef) {
  const requireFromServer = createRequire(join(serverRoot, 'package.json'))
  const Database = requireFromServer('better-sqlite3')
  const db = new Database(join(env.root, 'server.db'), { readonly: true })
  try {
    const row = db.prepare('SELECT id FROM attachments WHERE contentRef=?').get(contentRef)
    assert(row)
    return row.id
  } finally { db.close() }
}
