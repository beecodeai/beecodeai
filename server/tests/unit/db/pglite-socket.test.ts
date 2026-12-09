import { type ChildProcess, spawn } from 'node:child_process'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { Client } from 'pg'
import { afterEach, describe, expect, it } from 'vitest'

/**
 * :database 的通道合同（任务 45637）。三条都跑在官方 pglite-socket 上，靠仓库里的
 * patchedDependencies 让它们成立；补丁被上游覆盖或打不上时，用例会直接挂。
 */
const handles: Array<{ close: () => Promise<void> }> = []
const clients: Client[] = []
const children: Array<{ child: ChildProcess; exited: Promise<void> }> = []

async function startDb(): Promise<{ db: PGlite; port: number }> {
  const db = new PGlite()
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1', maxConnections: 1 })
  await server.start()
  handles.push({
    close: async () => {
      await server.stop()
      await db.close()
    },
  })
  return { db, port: server.port }
}

async function startDbProcess(): Promise<number> {
  const child = spawn(
    process.execPath,
    [new URL('../../fixtures/pglite-socket-server.mjs', import.meta.url).pathname],
    {
      cwd: new URL('../../..', import.meta.url).pathname,
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  children.push({ child, exited })
  return await new Promise<number>((resolve, reject) => {
    let buffer = ''
    const timer = setTimeout(() => reject(new Error('pglite db fixture did not start')), 20_000)
    child.stdout?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const match = buffer.match(/PORT (\d+)/)
      if (match) {
        clearTimeout(timer)
        resolve(Number(match[1]))
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
    })
    child.on('exit', (code) => {
      clearTimeout(timer)
      reject(new Error('pglite db fixture exited code=' + code + ' ' + buffer.slice(-300)))
    })
  })
}

function connect(port: number, options: { query_timeout?: number } = {}): Client {
  const client = new Client({
    connectionString: 'postgresql://postgres@127.0.0.1:' + port + '/postgres',
    connectionTimeoutMillis: 5_000,
    ...options,
  })
  // 服务端断开（拒绝/崩溃）时 pg 会在 client 上抛 'error'；不给监听器会变成未捕获异常。
  client.on('error', () => {})
  clients.push(client)
  return client
}

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      await client.end()
    } catch {
      // 已经被服务端断开的连接，end 会抛；这里只是收尾。
    }
  }
  for (const { child, exited } of children.splice(0)) {
    child.kill('SIGTERM')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 3_000))])
    if (child.exitCode === null) child.kill('SIGKILL')
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 1_000))])
  }
  for (const handle of handles.splice(0)) await handle.close()
})

describe('pglite socket', () => {
  it('一条查询抛错后，新连接仍然可用', async () => {
    const { db, port } = await startDb()
    const original = db.execProtocolRawStream.bind(db)
    let armed = false
    // 模拟队列里 runExclusive 抛错：0.2.20 的 catch 只 reject 不复位 processing，
    // 之后所有连接永久挂起；补丁改成 continue 后，队列还能继续处理。
    ;(db as unknown as { execProtocolRawStream: typeof original }).execProtocolRawStream = async (
      ...args
    ) => {
      if (armed) {
        armed = false
        throw new Error('injected query failure')
      }
      return original(...args)
    }

    const first = connect(port)
    await first.connect()
    armed = true
    await expect(first.query('select 1')).rejects.toThrow()

    const second = connect(port)
    await second.connect()
    expect((await second.query('select 2 as value')).rows[0]?.value).toBe(2)

    // 单连接是硬上限：第三个连接必须等第二个主动断开，否则会被拒绝（这也是合同的一部分）。
    await second.end()
    const third = connect(port)
    await third.connect()
    expect((await third.query('select 3 as value')).rows[0]?.value).toBe(3)
  })

  it('超限拒绝不会让监听器失去后续连接', async () => {
    const { port } = await startDb()
    const holder = connect(port)
    await holder.connect()
    expect((await holder.query('select 1 as value')).rows[0]?.value).toBe(1)

    // 空闲时的第二个连接由 accept 门或拒绝分支处理；两种路径都必须不泄漏连接计数。
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const extra = connect(port)
      await expect(extra.connect()).rejects.toThrow()
      try {
        await extra.end()
      } catch {
        // 连接可能根本没建立。
      }
    }

    expect((await holder.query('select 2 as value')).rows[0]?.value).toBe(2)
    await holder.end()

    const next = connect(port)
    await next.connect()
    expect((await next.query('select 3 as value')).rows[0]?.value).toBe(3)
  })

  it('查询超时后的重连是有界失败，查询结束即恢复', async () => {
    const port = await startDbProcess()
    const slow = connect(port, { query_timeout: 300 })
    await slow.connect()
    const startedAt = Date.now()
    await expect(slow.query('select pg_sleep(3)')).rejects.toThrow(/timeout/i)
    expect(Date.now() - startedAt).toBeLessThan(1_500)
    // 客户端侧超时不会替服务端关连接：必须主动关掉，否则单连接上限会一直拒绝新连接。
    await slow.end()

    // 阻塞窗口里重连：连接会先被内核接受，等当前查询跑完才走拒绝分支；补丁后是有界失败。
    const during = connect(port)
    const duringStart = Date.now()
    let duringError = ''
    try {
      await during.connect()
      await during.query('select 1')
    } catch (error) {
      duringError = error instanceof Error ? error.message : String(error)
    }
    expect(duringError).not.toBe('')
    expect(Date.now() - duringStart).toBeLessThan(8_000)

    // 查询已经跑完：再连必须很快成功，而不是计数卡死后的永久 reset。
    const after = connect(port)
    await after.connect()
    const afterStart = Date.now()
    expect((await after.query('select 4 as value')).rows[0]?.value).toBe(4)
    expect(Date.now() - afterStart).toBeLessThan(3_000)
  }, 20_000)
})
