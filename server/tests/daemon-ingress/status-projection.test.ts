import Database from 'better-sqlite3'
import { describe, expect, it } from 'vitest'
import { StatusProjector } from '../../src/status-projector.js'

function fixture() {
  const db = new Database(':memory:')
  db.exec(
    `CREATE TABLE sessions(id TEXT PRIMARY KEY,computer_id TEXT,last_status TEXT,last_status_at INTEGER,updated_at INTEGER);INSERT INTO sessions VALUES('s','c','idle',1,1)`,
  )
  return db
}
describe('status projection', () => {
  it('serializes fresh pulls and publishes each successful observation', async () => {
    const db = fixture()
    let concurrent = 0,
      max = 0
    const values = ['preparing', 'turn_running'] as const
    const published: unknown[] = []
    const projector = new StatusProjector(
      db,
      async () => {
        concurrent++
        max = Math.max(max, concurrent)
        const value = values.shift()
        if (!value) throw new Error('missing status')
        await new Promise((r) => setTimeout(r, 5))
        concurrent--
        return value
      },
      (e) => published.push(e),
    )
    await Promise.all([projector.refresh('s'), projector.refresh('s')])
    expect(max).toBe(1)
    expect(
      (
        db.prepare('SELECT last_status FROM sessions WHERE id=?').get('s') as {
          last_status: string
        }
      ).last_status,
    ).toBe('turn_running')
    expect(published).toHaveLength(2)
    await projector.stop()
  })
  it('leaves projection and publisher unchanged when pull fails', async () => {
    const db = fixture()
    const published: unknown[] = []
    const projector = new StatusProjector(
      db,
      async () => {
        throw new Error('offline')
      },
      (e) => published.push(e),
    )
    await expect(projector.refresh('s')).rejects.toThrow('offline')
    expect(
      db.prepare('SELECT last_status,last_status_at FROM sessions WHERE id=?').get('s'),
    ).toEqual({ last_status: 'idle', last_status_at: 1 })
    expect(published).toEqual([])
    await projector.stop()
  })
  it('projects missing inventory only after a successful full list', async () => {
    const db = fixture()
    db.exec("INSERT INTO sessions VALUES('missing','c','ended',2,2)")
    const published: unknown[] = []
    const projector = new StatusProjector(
      db,
      async () => 'idle',
      (e) => published.push(e),
    )
    await projector.applyInventory('c', [{ session_id: 's', last_status: 'preparing' }])
    expect(db.prepare('SELECT id,last_status FROM sessions ORDER BY id').all()).toEqual([
      { id: 'missing', last_status: 'not_running' },
      { id: 's', last_status: 'preparing' },
    ])
    expect(published).toHaveLength(2)
    await projector.stop()
  })
})

it('rejects duplicate or foreign inventory atomically without changes or events', async () => {
  const db = fixture()
  const published: unknown[] = []
  const projector = new StatusProjector(
    db,
    async () => 'idle',
    (event) => published.push(event),
  )
  const before = db.prepare('SELECT * FROM sessions').all()
  await expect(
    projector.applyInventory('c', [
      { session_id: 's', last_status: 'preparing' },
      { session_id: 's', last_status: 'ended' },
    ]),
  ).rejects.toThrow('InvalidDaemonResponse')
  await expect(
    projector.applyInventory('c', [{ session_id: 'foreign', last_status: 'idle' }]),
  ).rejects.toThrow('InvalidDaemonResponse')
  expect(db.prepare('SELECT * FROM sessions').all()).toEqual(before)
  expect(published).toEqual([])
  await projector.stop()
})

it('waits for an in-flight pull and prevents writes or events after stop begins', async () => {
  const db = fixture()
  const published: unknown[] = []
  let release!: () => void
  const blocked = new Promise<void>((resolve) => (release = resolve))
  const projector = new StatusProjector(
    db,
    async () => {
      await blocked
      return 'ended'
    },
    (event) => published.push(event),
  )
  const before = db
    .prepare('SELECT last_status,last_status_at,updated_at FROM sessions WHERE id=?')
    .get('s')
  const refresh = projector.refresh('s')
  const stopping = projector.stop()
  release()
  await Promise.allSettled([refresh, stopping])
  expect(
    db.prepare('SELECT last_status,last_status_at,updated_at FROM sessions WHERE id=?').get('s'),
  ).toEqual(before)
  expect(published).toEqual([])
})
