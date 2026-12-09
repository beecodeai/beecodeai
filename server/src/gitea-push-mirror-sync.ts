import { eq } from 'drizzle-orm'
import type { ServerOrm } from './db/database.js'
import { repos } from './db/schema.js'
import {
  createCallContext,
  listGiteaPushMirrors,
  listMirrorsOrDisabled,
  syncAllGiteaPushMirrors,
} from './gitea-push-mirror-client.js'
import {
  GITEA_PUSH_MIRROR_BUDGET_MS,
  type GiteaPushMirror,
  type RepoPushMirrorView,
  toGiteaPushMirrorError,
} from './gitea-push-mirror-contract.js'
import { pushMirrorSyncTimeoutMs, toRepoPushMirror } from './gitea-push-mirror-mapping.js'
import type { SecretBox } from './secret-box.js'

// ── 进程内同步去重（单实例；重启后内存状态清空 = 结果未知，不伪造成功） ──

type SyncState = { pending: boolean }

const syncStates = new Map<number, SyncState>()
const syncRuns = new Map<number, Promise<void>>()

function syncViewFlags(repoId: number): { syncing: boolean; syncPending: boolean } {
  const state = syncStates.get(repoId)
  return { syncing: state !== undefined, syncPending: state?.pending === true }
}

export function buildView(
  repoId: number,
  repoMissingValue: boolean,
  archivedValue: boolean,
  mirrors: GiteaPushMirror[],
): RepoPushMirrorView {
  return {
    repoMissing: repoMissingValue,
    archived: archivedValue,
    ...syncViewFlags(repoId),
    mirrors: repoMissingValue ? [] : mirrors.map(toRepoPushMirror),
  }
}

async function runSyncOnce(repoId: number, orm: ServerOrm, box: SecretBox): Promise<void> {
  const [repo] = await orm
    .select({
      id: repos.id,
      repoType: repos.repoType,
      giteaRepoName: repos.giteaRepoName,
      deletedAt: repos.deletedAt,
    })
    .from(repos)
    .where(eq(repos.id, repoId))
    .limit(1)
  if (
    !repo ||
    repo.deletedAt !== null ||
    repo.repoType !== 'builtin_gitea' ||
    repo.giteaRepoName === null
  )
    return
  const repoName = String(repo.giteaRepoName)
  try {
    const listCtx = await createCallContext(orm, box, Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS)
    const mirrors = await listMirrorsOrDisabled(listCtx, repoName)
    if (mirrors.length === 0) return
    // 不短超时：Gitea 用请求上下文同步，客户端断开会让 git 子进程残留且状态不落库。
    const syncCtx = await createCallContext(
      orm,
      box,
      Date.now() + pushMirrorSyncTimeoutMs(mirrors.length),
    )
    const outcome = await syncAllGiteaPushMirrors(syncCtx, repoName)
    // 200/422 都重新拉列表：422 只代表至少一条失败，其它条可能已成功。
    const refreshCtx = await createCallContext(orm, box, Date.now() + GITEA_PUSH_MIRROR_BUDGET_MS)
    const refreshed = await listGiteaPushMirrors(refreshCtx, repoName)
    console.info('[gitea] push mirror 同步结束', {
      repoId,
      outcome,
      mirrors: refreshed.length,
      failed: refreshed.filter((mirror) => mirror.lastError !== null).length,
    })
  } catch (error) {
    // 超时 / 重启 / Gitea 异常都属于「结果未知」：不落任何成功状态，UI 轮询 get 看真实结果。
    const mapped = toGiteaPushMirrorError(error)
    console.warn('[gitea] push mirror 后台同步失败', {
      repoId,
      code: mapped.code,
      detail: mapped.detail,
    })
  }
}

function runSyncLoop(repoId: number, state: SyncState, orm: ServerOrm, box: SecretBox): void {
  const run = (async () => {
    try {
      do {
        // 清 pending 再跑：跑的过程中再点同步 / 添加目标会重新置 true，结束后再跑一次。
        state.pending = false
        await runSyncOnce(repoId, orm, box)
      } while (state.pending)
    } finally {
      // 先清 state 再清 run，二者在同一 tick 内完成；期间不可能触发新的同步。
      if (syncStates.get(repoId) === state) {
        syncStates.delete(repoId)
        syncRuns.delete(repoId)
      }
    }
  })()
  syncRuns.set(repoId, run)
  // runSyncOnce 内部已 catch 并 warn，finally 只操作 Map：run 实际不会 reject，
  // 这里只让 void 掉的 promise 不产生 unhandledRejection。
  void run.catch(() => undefined)
}

export function triggerSync(
  orm: ServerOrm,
  box: SecretBox,
  repoId: number,
): { started: boolean; queued: boolean } {
  const current = syncStates.get(repoId)
  if (current) {
    current.pending = true
    return { started: false, queued: true }
  }
  const state: SyncState = { pending: false }
  syncStates.set(repoId, state)
  runSyncLoop(repoId, state, orm, box)
  return { started: true, queued: false }
}

/** 测试 / 优雅退出用：等所有 repo 的后台同步真正跑完。 */
export async function awaitPushMirrorSyncs(): Promise<void> {
  while (syncRuns.size > 0) await Promise.allSettled([...syncRuns.values()])
}
