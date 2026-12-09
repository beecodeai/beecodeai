import { and, asc, eq, inArray } from 'drizzle-orm'
import { numberArray } from './business-shared.js'
import { activeCredential, type CredentialRow } from './credential-policy.js'
import type { ServerOrm } from './db/database.js'
import { credentialFiles, tasks, teams, users } from './db/schema.js'
import type { SecretBox } from './secret-box.js'
import { SECRET_AAD } from './secret-fields.js'
import { taskRepoNotDeleted } from './task-visibility.js'

type OwnerMaps = {
  usersById: Map<number, { name: string; status: string }>
  teamsById: Map<number, { name: string; ownerUserId: number; deletedAt: number | null }>
  tasksById: Map<number, string>
}

async function ownerMaps(orm: ServerOrm, rows: CredentialRow[]): Promise<OwnerMaps> {
  const userIds = [
    ...new Set(
      rows
        .map((row) => row.ownerUserId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const teamIds = [
    ...new Set(
      rows
        .map((row) => row.teamId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const taskIds = [
    ...new Set(
      rows
        .map((row) => row.taskId)
        .filter((v): v is number => v !== null && v !== undefined)
        .map((v) => Number(v)),
    ),
  ]
  const [userRows, teamRows, taskRows] = await Promise.all([
    userIds.length
      ? orm
          .select({ id: users.id, displayName: users.displayName, status: users.status })
          .from(users)
          .where(inArray(users.id, userIds))
      : Promise.resolve([]),
    teamIds.length
      ? orm
          .select({
            id: teams.id,
            name: teams.name,
            ownerUserId: teams.ownerUserId,
            deletedAt: teams.deletedAt,
          })
          .from(teams)
          .where(inArray(teams.id, teamIds))
      : Promise.resolve([]),
    taskIds.length
      ? orm
          .select({ id: tasks.id, title: tasks.title })
          .from(tasks)
          .where(inArray(tasks.id, taskIds))
      : Promise.resolve([]),
  ])
  return {
    usersById: new Map(
      userRows.map((row) => [Number(row.id), { name: row.displayName, status: row.status }]),
    ),
    teamsById: new Map(
      teamRows.map((row) => [
        Number(row.id),
        {
          name: row.name,
          ownerUserId: Number(row.ownerUserId),
          deletedAt: row.deletedAt === null ? null : Number(row.deletedAt),
        },
      ]),
    ),
    tasksById: new Map(taskRows.map((row) => [Number(row.id), String(row.title)])),
  }
}

function credentialSummary(
  row: CredentialRow,
  maps: OwnerMaps,
  taskCount: number,
  files: Array<Record<string, unknown>>,
  box: SecretBox,
) {
  const ownerUserId = row.ownerUserId === null ? null : Number(row.ownerUserId)
  const teamId = row.teamId === null || row.teamId === undefined ? null : Number(row.teamId)
  const ownerTaskId = row.taskId === null || row.taskId === undefined ? null : Number(row.taskId)
  const ownerUser = ownerUserId === null ? undefined : maps.usersById.get(ownerUserId)
  const team = teamId === null ? undefined : maps.teamsById.get(teamId)
  const frozen =
    ownerTaskId !== null
      ? false
      : teamId === null
        ? ownerUser === undefined || ownerUser.status !== 'active'
        : team === undefined || team.deletedAt !== null
  return {
    id: Number(row.id),
    name: String(row.name),
    description: String(row.description),
    instructions: String(row.instructions),
    envConfigured: box.open(SECRET_AAD.credentialsEnvText, String(row.envText)).length > 0,
    teamId,
    teamName: team?.name ?? null,
    ownerUserId,
    ownerName: ownerUser?.name ?? null,
    scope: ownerTaskId !== null ? 'task' : teamId === null ? 'personal' : 'team',
    taskId: ownerTaskId,
    taskTitle: ownerTaskId === null ? null : (maps.tasksById.get(ownerTaskId) ?? null),
    autoMaterialize: row.autoMaterialize === true,
    taskCount,
    frozen,
    files,
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt),
  }
}

export async function summariesFor(orm: ServerOrm, rows: CredentialRow[], box: SecretBox) {
  if (rows.length === 0) return []
  const maps = await ownerMaps(orm, rows)
  const ids = rows.map((row) => Number(row.id))
  const [fileRows, openTaskRows] = await Promise.all([
    orm
      .select({
        id: credentialFiles.id,
        credentialId: credentialFiles.credentialId,
        name: credentialFiles.name,
        contentEncoding: credentialFiles.contentEncoding,
        sizeBytes: credentialFiles.sizeBytes,
        createdAt: credentialFiles.createdAt,
        updatedAt: credentialFiles.updatedAt,
      })
      .from(credentialFiles)
      .where(inArray(credentialFiles.credentialId, ids))
      .orderBy(asc(credentialFiles.name)),
    orm
      .select({ credentialIds: tasks.credentialIds })
      .from(tasks)
      .where(and(eq(tasks.status, 'open'), taskRepoNotDeleted(orm))),
  ])
  const filesById = new Map<number, Array<Record<string, unknown>>>()
  for (const file of fileRows) {
    const list = filesById.get(Number(file.credentialId)) ?? []
    list.push({
      id: Number(file.id),
      name: String(file.name),
      contentEncoding: String(file.contentEncoding),
      sizeBytes: Number(file.sizeBytes),
      createdAt: Number(file.createdAt),
      updatedAt: Number(file.updatedAt),
    })
    filesById.set(Number(file.credentialId), list)
  }
  const counts = new Map<number, number>()
  for (const task of openTaskRows) {
    for (const id of new Set(numberArray(task.credentialIds))) {
      counts.set(id, (counts.get(id) ?? 0) + 1)
    }
  }
  return rows.map((row) =>
    credentialSummary(
      row,
      maps,
      counts.get(Number(row.id)) ?? 0,
      filesById.get(Number(row.id)) ?? [],
      box,
    ),
  )
}

export async function summaryById(orm: ServerOrm, id: number, box: SecretBox) {
  const row = await activeCredential(orm, id)
  const [summary] = await summariesFor(orm, [row], box)
  return summary
}

/** credential/get / credential/reveal / list 共用的凭证明细（无 envText / 文件正文；明文只在 reveal）。 */
export async function detailResponse(orm: ServerOrm, row: CredentialRow, box: SecretBox) {
  const [summary] = await summariesFor(orm, [row], box)
  return summary
}
