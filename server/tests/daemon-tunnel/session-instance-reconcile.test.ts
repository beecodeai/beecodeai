import { asc, eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { sessions } from '../../src/db/schema.js'
import { type DaemonSeamHarness, startDaemonSeamHarness } from './harness.js'

let harness: DaemonSeamHarness
let loseNextRegistrationCas = false
let casRaceCounter = 0
const recoverComputer = vi.fn()

beforeAll(async () => {
  harness = await startDaemonSeamHarness({
    instanceId: 'inst-old',
    recoverComputer,
    registryOptions: {
      beforeRegistration: async ({ computerId }) => {
        if (!loseNextRegistrationCas) return
        // 模拟并发注册在 authenticate 读取实例之后、CAS 之前抢先切换了 instanceId。
        casRaceCounter += 1
        await harness.target.query('UPDATE "computers" SET "instanceId"=$1 WHERE id=$2', [
          `inst-race-${casRaceCounter}`,
          computerId,
        ])
      },
    },
  })
  await harness.waitForReachable(20000)
}, 30000)

afterAll(async () => {
  await harness?.stop()
})

const statusOf = async (id: number) => {
  const [row] = await harness.db.orm
    .select({ id: sessions.id, lastStatus: sessions.lastStatus })
    .from(sessions)
    .where(eq(sessions.id, id))
  return row
}

describe('Daemon instance change reconciles in-flight Sessions', () => {
  it('fails only in-flight active Sessions when a new instance registers', async () => {
    await harness.target.query(
      `INSERT INTO "sessions" ("id","taskId","agentId","computerId","desiredState","lastStatus","lastStatusAt","createdAt","updatedAt") VALUES
        (101,101,101,$1,'active','preparing',1,1,1),
        (102,102,102,$1,'active','turn_running',1,1,1),
        (103,103,103,$1,'active','idle',1,1,1),
        (104,104,104,$1,'active','turn_error',1,1,1),
        (105,105,105,$1,'active','failed',1,1,1),
        (106,106,106,$1,'active',NULL,NULL,1,1),
        (107,107,107,$1,'ended','turn_running',1,1,1)`,
      [harness.computerId],
    )

    recoverComputer.mockClear()
    await harness.restartDaemon('inst-new')
    await harness.waitForReachable(20000)

    // 实例接管后按目标态恢复：对 active 会话触发 recoverComputer。
    await vi.waitFor(() => expect(recoverComputer).toHaveBeenCalledWith(harness.computerId))

    const statuses = await harness.db.orm
      .select({ id: sessions.id, lastStatus: sessions.lastStatus })
      .from(sessions)
      .orderBy(asc(sessions.id))
    expect(statuses).toEqual([
      { id: 101, lastStatus: 'failed' },
      { id: 102, lastStatus: 'failed' },
      { id: 103, lastStatus: 'idle' },
      { id: 104, lastStatus: 'turn_error' },
      { id: 105, lastStatus: 'failed' },
      { id: 106, lastStatus: null },
      { id: 107, lastStatus: 'turn_running' },
    ])
  })

  it('does not fail Sessions when the same instance reconnects', async () => {
    await harness.target.query(`UPDATE "sessions" SET "lastStatus"='turn_running' WHERE "id"=103`)
    recoverComputer.mockClear()
    await harness.restartDaemon('inst-new')
    await harness.waitForReachable(20000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(recoverComputer).not.toHaveBeenCalled()
    expect(await statusOf(103)).toEqual({ id: 103, lastStatus: 'turn_running' })
  })

  it('does not reconcile in-flight Sessions when the registration CAS loses to a concurrent instance', async () => {
    await harness.target.query(`UPDATE "sessions" SET "lastStatus"='turn_running' WHERE "id"=102`)
    loseNextRegistrationCas = true
    recoverComputer.mockClear()
    const racesBefore = casRaceCounter
    try {
      await harness.restartDaemon('inst-old')
      // 注册被 CAS 拒绝后 fixture 收到 4409 关闭并退出；等它退出即证明注册流程已落定。
      await harness.waitForDaemonExit(15000)
    } finally {
      loseNextRegistrationCas = false
    }

    // 先证明并发改写确实执行过；否则 fixture 未连上时下面的断言会空过。
    expect(casRaceCounter).toBe(racesBefore + 1)
    // 注册未成功，不得产生任何收口（否则会给出假 session.updated 事件）。
    expect(harness.registry.isReachable(harness.computerId)).toBe(false)
    expect(recoverComputer).not.toHaveBeenCalled()
    expect(await statusOf(102)).toEqual({ id: 102, lastStatus: 'turn_running' })
  })
})
