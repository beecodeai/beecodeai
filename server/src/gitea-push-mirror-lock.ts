import { eq } from 'drizzle-orm'
import type { ServerDbHandle } from './db/database.js'
import { repos } from './db/schema.js'
import { repoNotReady } from './gitea-push-mirror-contract.js'
import { RpcError } from './rpc.js'

/**
 * 同一代码库的「代码同步」类操作串行化（进程内）。
 *
 * 这些操作（增删代码同步、删代码库、删团队时停同步）都要调 Gitea 的 HTTP；而事务一旦跨越
 * 网络 I/O，就会在主机版单连接 PGlite 上占住唯一的数据库连接，把其它请求拖到连接超时。
 * 所以网络动作必须移到事务外——但「同一库同时只有一个代码同步操作」这个原语义不能丢：
 * 否则并发添加可能建出两条镜像，或者删除代码库时刚停完镜像、又被并发的添加加回一条。
 *
 * 原来靠数据库行锁（teams FOR SHARE + repos FOR UPDATE）串行，行锁跨网络正是要去掉的东西。
 * 换成进程内按 repoId 排队：Server 在一个部署里只有一个进程（主机版 :server 进程、
 * 容器单实例），所以进程内串行等价于原来的行锁效果，且不占用数据库连接。
 *
 * 如果将来一个部署要跑多个 Server 进程，这个串行器要换成数据库 advisory lock；
 * 它不负责跨进程互斥。
 */
const tails = new Map<number, Promise<unknown>>()

export async function acquireRepoMirrorLock(repoId: number): Promise<() => void> {
  const previous = tails.get(repoId)
  let release!: () => void
  const current = new Promise<void>((resolve) => {
    release = resolve
  })
  tails.set(repoId, current)
  if (previous !== undefined) await previous.catch(() => undefined)
  let released = false
  return () => {
    if (released) return
    released = true
    release()
    if (tails.get(repoId) === current) tails.delete(repoId)
  }
}

/** 回调形式：拿到锁执行 run，结束（含抛错）释放。 */
export async function withRepoMirrorLock<T>(repoId: number, run: () => Promise<T>): Promise<T> {
  const release = await acquireRepoMirrorLock(repoId)
  try {
    return await run()
  } finally {
    release()
  }
}

export interface MirrorRepo {
  id: number
  name: string
  teamId: number
  giteaRepoName: string
  giteaRepoId: number
}

/**
 * 读一行代码库并校验它可做代码同步操作。必须在拿到 {@link withRepoMirrorLock} 之后调用：
 * 等锁期间库可能已被删除或改动，靠这次重读把「操作对象」定在锁住后的最新状态。
 */
export async function loadMirrorRepo(orm: ServerDbHandle, repoId: number): Promise<MirrorRepo> {
  const [repo] = await orm.select().from(repos).where(eq(repos.id, repoId)).limit(1)
  if (!repo || repo.deletedAt !== null) throw new RpcError('ObjectNotFound', '对象不存在')
  if (repo.repoType !== 'builtin_gitea')
    throw new RpcError('InvalidParams', '只有内置 Gitea 代码库支持代码同步')
  if (repo.giteaRepoName === null || repo.giteaRepoId === null) throw repoNotReady()
  return {
    id: Number(repo.id),
    name: repo.name,
    teamId: Number(repo.teamId),
    giteaRepoName: repo.giteaRepoName,
    giteaRepoId: Number(repo.giteaRepoId),
  }
}
