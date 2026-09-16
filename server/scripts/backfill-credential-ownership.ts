/**
 * 归属回填：把「Credential 归属哪个 Repo」和「是否自动物化」写进凭证。
 *
 * - 归属值来自同目录留档 artifact `credential-ownership-map.json`（只读、可审计）。
 * - autoMaterialize 由「该凭证是否在其归属 Repo 的旧 credentialIds 里」推导。
 * - 默认 `--dry-run`（不写库）；`--apply` 单事务、只写 `repoId IS NULL` 的行，可重复执行。
 * - 只连生产 canonical 库：必须显式提供 `BEECODEAI_SERVER_DATABASE_URL`。
 * - 本任务只交付脚本；执行在上线/部署时由部署执行者按部署文档进行。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from 'pg'

export type MapEntry = {
  credentialId: number
  repoId: number | null
  rule: string
  evidence: string
}
export type MapFile = { entries: MapEntry[] }
export type CredentialRow = { id: number; repoId: number | null }
export type RepoRow = {
  id: number
  name: string
  repoType: string
  deletedAt: string | null
  credentialIds: number[]
}
export type PlannedWrite = { credentialId: number; repoId: number; autoMaterialize: boolean }
export type BackfillPlan = {
  toWrite: PlannedWrite[]
  consistent: number[]
  mismatch: Array<{ credentialId: number; current: number; mapped: number }>
  invalidTarget: Array<{ credentialId: number; repoId: number; reason: string }>
  missingCredential: number[]
  uncovered: number[]
  nonOwnerMaterialized: Array<{ credentialId: number; repoId: number }>
}

export function planCredentialOwnershipBackfill(input: {
  credentials: CredentialRow[]
  repos: RepoRow[]
  entries: MapEntry[]
}): BackfillPlan {
  const { credentials, repos, entries } = input
  const repoById = new Map(repos.map((repo) => [Number(repo.id), repo]))
  const credentialById = new Map(
    credentials.map((credential) => [Number(credential.id), credential]),
  )
  const materializing = new Set<string>()
  for (const repo of repos)
    for (const credentialId of repo.credentialIds) materializing.add(`${repo.id}:${credentialId}`)

  const toWrite: PlannedWrite[] = []
  const consistent: number[] = []
  const mismatch: BackfillPlan['mismatch'] = []
  const invalidTarget: BackfillPlan['invalidTarget'] = []
  const missingCredential: number[] = []

  for (const entry of entries) {
    const credential = credentialById.get(entry.credentialId)
    if (!credential) {
      missingCredential.push(entry.credentialId)
      continue
    }
    if (entry.repoId === null) {
      invalidTarget.push({ credentialId: entry.credentialId, repoId: -1, reason: 'missing-map' })
      continue
    }
    const repo = repoById.get(entry.repoId)
    const reason = !repo
      ? 'missing'
      : repo.deletedAt !== null
        ? 'deleted'
        : repo.repoType === 'systemTest'
          ? 'systemTest'
          : null
    if (reason) {
      invalidTarget.push({ credentialId: entry.credentialId, repoId: entry.repoId, reason })
      continue
    }
    if (credential.repoId === null) {
      toWrite.push({
        credentialId: entry.credentialId,
        repoId: entry.repoId,
        autoMaterialize: materializing.has(`${entry.repoId}:${entry.credentialId}`),
      })
    } else if (Number(credential.repoId) === entry.repoId) {
      consistent.push(entry.credentialId)
    } else {
      mismatch.push({
        credentialId: entry.credentialId,
        current: Number(credential.repoId),
        mapped: entry.repoId,
      })
    }
  }

  // 未覆盖 = 仍无归属且不在「有合法目标」的 map 里；这些会挡住 SET NOT NULL。
  const covered = new Set(
    entries
      .filter((entry) => entry.repoId !== null && repoById.has(entry.repoId))
      .map((entry) => entry.credentialId),
  )
  const uncovered = credentials
    .filter((credential) => credential.repoId === null && !covered.has(Number(credential.id)))
    .map((credential) => Number(credential.id))

  const nonOwnerMaterialized: BackfillPlan['nonOwnerMaterialized'] = []
  for (const credential of credentials) {
    if (credential.repoId === null) continue
    for (const repo of repos)
      if (
        repo.id !== Number(credential.repoId) &&
        repo.credentialIds.includes(Number(credential.id))
      )
        nonOwnerMaterialized.push({ credentialId: Number(credential.id), repoId: Number(repo.id) })
  }

  return {
    toWrite,
    consistent,
    mismatch,
    invalidTarget,
    missingCredential,
    uncovered,
    nonOwnerMaterialized,
  }
}

export function hasBlockers(plan: BackfillPlan): boolean {
  return (
    plan.mismatch.length +
      plan.invalidTarget.length +
      plan.missingCredential.length +
      plan.uncovered.length >
    0
  )
}

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply')
  const map = JSON.parse(
    readFileSync(
      join(dirname(fileURLToPath(import.meta.url)), 'credential-ownership-map.json'),
      'utf8',
    ),
  ) as MapFile

  const client = new Client({ connectionString: required('BEECODEAI_SERVER_DATABASE_URL') })
  await client.connect()
  try {
    const credentials = (
      await client.query<CredentialRow>('SELECT id, "repoId" FROM credentials ORDER BY id')
    ).rows
    const repos = (
      await client.query<RepoRow>(
        'SELECT id, name, "repoType", "deletedAt", "credentialIds" FROM repos ORDER BY id',
      )
    ).rows
    const plan = planCredentialOwnershipBackfill({ credentials, repos, entries: map.entries })

    console.log(
      JSON.stringify(
        {
          mode: apply ? 'apply' : 'dry-run',
          toWrite: plan.toWrite.length,
          consistent: plan.consistent.length,
          mismatch: plan.mismatch,
          invalidTarget: plan.invalidTarget,
          missingCredential: plan.missingCredential,
          uncovered: plan.uncovered,
          nonOwnerMaterialized: plan.nonOwnerMaterialized,
          autoMaterializeTrue: plan.toWrite
            .filter((item) => item.autoMaterialize)
            .map((item) => item.credentialId),
        },
        null,
        2,
      ),
    )

    if (hasBlockers(plan)) {
      console.error(
        'blocked: mismatch/invalidTarget/missingCredential/uncovered need manual mapping/decision before apply',
      )
      process.exitCode = 1
      return
    }
    if (plan.nonOwnerMaterialized.length > 0)
      console.error(
        `report: ${plan.nonOwnerMaterialized.length} credential(s) were materialized by a non-owner repo; they will materialize in their owner repo after apply`,
      )
    if (!apply) return

    await client.query('BEGIN')
    try {
      for (const item of plan.toWrite) {
        await client.query(
          'UPDATE credentials SET "repoId" = $1, "autoMaterialize" = $2, "updatedAt" = $3 WHERE id = $4 AND "repoId" IS NULL',
          [item.repoId, item.autoMaterialize, Date.now(), item.credentialId],
        )
      }
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    }
    console.log(`applied ${plan.toWrite.length} row(s)`)
  } finally {
    await client.end()
  }
}

if (process.argv[1]?.endsWith('backfill-credential-ownership.ts')) await main()
