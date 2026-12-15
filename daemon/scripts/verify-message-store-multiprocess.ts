/**
 * Permanent cross-process verification for the Messages Writer/Reader seam.
 *
 * Run: `bun scripts/verify-message-store-multiprocess.ts`
 */

import { Database } from 'bun:sqlite'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import {
  SessionMessageReader,
  SessionMessageWriter,
} from '../src/session/message-store/sqlite-store'

const [role, dbPath, countArg] = process.argv.slice(2)
const count = Number(countArg ?? 100_000)
// Message Store keys rows by numeric sessionId; the isolated DB path already scopes this run.
const verificationSessionId = 1

function append(writer: SessionMessageWriter, value: number): number {
  return writer.append(
    {
      runtimeType: 'verification',
      kind: 'raw',
      contentType: value % 3 === 0 ? 'control_fact' : 'unknown',
      refSeq: null,
      content: JSON.stringify(
        value % 3 === 0 ? { type: 'TurnEnded', outcome: 'completed' } : { value },
      ),
    },
    value % 2 === 0
      ? [
          {
            runtimeType: 'verification',
            kind: 'normalized',
            contentType: 'sdk_message',
            refSeq: null,
            content: JSON.stringify({ type: 'assistant', value }),
          },
        ]
      : [],
  ).committedThrough
}

function send(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`)
}

async function childReader(): Promise<void> {
  const reader = new SessionMessageReader(verificationSessionId, dbPath!)
  let observed = 0
  send({ type: 'ready' })
  const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
  for await (const line of lines) {
    if (line !== 'observe') continue
    const maxSeq = reader.maxSeq()
    const rows = reader.listAfter(observed, maxSeq)
    observed = maxSeq
    send({ type: 'observed', maxSeq, seqs: rows.map((row) => row.seq) })
  }
  reader.close()
}

if (role === 'writer') {
  const writer = new SessionMessageWriter(verificationSessionId, dbPath!)
  const acknowledgements = createInterface({ input: process.stdin, crlfDelay: Infinity })
  const ackIterator = acknowledgements[Symbol.asyncIterator]()
  for (let value = 1; value <= count; value++) {
    send({ type: 'committed', watermark: append(writer, value) })
    if (value <= 10) await ackIterator.next()
  }
  acknowledgements.close()
  writer.close()
} else if (role === 'hold-writer') {
  const writer = new SessionMessageWriter(verificationSessionId, dbPath!)
  append(writer, 1)
  setInterval(() => undefined, 1_000)
} else if (role === 'reader') {
  await childReader()
} else if (role === 'crash-transaction') {
  // Deliberately hold an uncommitted SQLite transaction for SIGKILL verification.
  const db = new Database(dbPath!)
  db.exec('BEGIN IMMEDIATE')
  db.prepare(
    `INSERT INTO messages (createdAt, runtimeType, kind, contentType, refSeq, content)
     VALUES (?, 'verification', 'raw', 'unknown', NULL, '{}')`,
  ).run(Date.now())
  send({ type: 'transaction-open' })
  setInterval(() => undefined, 1_000)
} else if (!role) {
  const dir = mkdtempSync(join(tmpdir(), 'message-store-multiprocess-'))
  const path = join(dir, 'messages.sqlite')
  const script = process.argv[1]!
  const start = (childRole: string, childCount = count) =>
    spawn(process.execPath, [script, childRole, path, String(childCount)], {
      stdio: ['pipe', 'pipe', 'pipe'],
    })
  const readJson = async (child: ReturnType<typeof start>) => {
    const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })
    const result = await lines[Symbol.asyncIterator]().next()
    lines.close()
    if (result.done) throw new Error(`child ${child.pid} exited before protocol response`)
    return JSON.parse(result.value) as Record<string, unknown>
  }
  const waitExit = (child: ReturnType<typeof start>) =>
    new Promise<void>((resolve, reject) =>
      child.once('exit', (code) => (code === 0 || code === null ? resolve() : reject(code))),
    )

  try {
    // Bootstrap first; readers must never create schema or WAL state.
    const bootstrap = new SessionMessageWriter(verificationSessionId, path)
    bootstrap.close()

    const uncommitted = start('crash-transaction', 1)
    if ((await readJson(uncommitted)).type !== 'transaction-open') {
      throw new Error('transaction child did not begin')
    }
    uncommitted.kill('SIGKILL')
    await waitExit(uncommitted)
    const rollbackReader = new SessionMessageReader(verificationSessionId, path)
    if (rollbackReader.maxSeq() !== 0)
      throw new Error('SIGKILL retained an uncommitted transaction')
    rollbackReader.close()

    const fastReader = start('reader')
    const slowReader = start('reader')
    if (
      (await readJson(fastReader)).type !== 'ready' ||
      (await readJson(slowReader)).type !== 'ready'
    ) {
      throw new Error('reader bootstrap failed')
    }

    const writer = start('writer', count)
    const committed: number[] = []
    let observedCommits = 0
    const writerLines = createInterface({ input: writer.stdout!, crlfDelay: Infinity })
    for await (const line of writerLines) {
      const message = JSON.parse(line) as { type: string; watermark: number }
      if (message.type !== 'committed') continue
      if (observedCommits < 10) {
        fastReader.stdin!.write('observe\n')
        const seen = await readJson(fastReader)
        if (seen.maxSeq !== message.watermark) {
          throw new Error(`WAL reader saw ${seen.maxSeq}, expected ${message.watermark}`)
        }
        committed.push(...(seen.seqs as number[]))
        observedCommits++
        writer.stdin!.write('ack\n')
      }
    }
    await waitExit(writer)

    slowReader.stdin!.write('observe\n')
    const slow = await readJson(slowReader)
    const expected = Array.from({ length: committed.length }, (_, index) => index + 1)
    if (
      committed.join(',') !== expected.join(',') ||
      (slow.seqs as number[]).length !== count + Math.floor(count / 2)
    ) {
      throw new Error('reader sequence replay is not contiguous')
    }

    // A checkpoint must not hide WAL rows from a reader that remains open.
    const checkpoint = new Database(path)
    checkpoint.exec('PRAGMA wal_checkpoint(PASSIVE)')
    checkpoint.close()
    fastReader.stdin!.write('observe\n')
    await readJson(fastReader)
    fastReader.stdin!.end()
    slowReader.stdin!.end()

    // A live writer cannot be displaced; SIGKILL leaves a verifiable stale lease.
    const held = start('hold-writer', 1)
    await new Promise((resolve) => setTimeout(resolve, 100))
    const blocked = spawnSync(process.execPath, [script, 'writer', path, '1'], {
      encoding: 'utf8',
    })
    if (blocked.status === 0) throw new Error('second writer acquired a live lease')
    held.kill('SIGKILL')
    await waitExit(held)

    const takeover = new SessionMessageWriter(verificationSessionId, path)
    const terminalWatermark = append(takeover, count + 1)
    takeover.close()
    const handoffReader = new SessionMessageReader(verificationSessionId, path)
    if (handoffReader.maxSeq() !== terminalWatermark)
      throw new Error('terminal handoff was not durable')
    const rows = handoffReader.listAfter(0, terminalWatermark)
    if (rows.length !== terminalWatermark || rows.some((row, index) => row.seq !== index + 1)) {
      throw new Error('100k raw/normalized/control sequence is not contiguous')
    }
    handoffReader.close()
    console.log(`message store multiprocess verification passed (${terminalWatermark} rows)`)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
