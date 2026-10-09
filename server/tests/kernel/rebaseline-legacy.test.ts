import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  decideRebaseline,
  OLD_LAST_WHEN,
  parseArgs,
  readBaseline,
} from '../../scripts/rebaseline-legacy.mjs'

const dirs: string[] = []
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop() as string, { recursive: true, force: true })
})

function makeBaseline(when = 1791557128554, entryCount = 1): string {
  const dir = mkdtempSync(join(tmpdir(), 'rebaseline-'))
  dirs.push(dir)
  mkdirSync(join(dir, 'meta'))
  writeFileSync(join(dir, '0000_canonical-postgresql.sql'), 'CREATE TABLE "x" ("id" integer);')
  const entries = Array.from({ length: entryCount }, (_, i) => ({
    idx: i,
    tag: i === 0 ? '0000_canonical-postgresql' : '000' + i + '_x',
    when,
  }))
  writeFileSync(join(dir, 'meta', '_journal.json'), JSON.stringify({ entries }))
  return dir
}

const oldTip = {
  rowCount: 62,
  lastWhen: OLD_LAST_WHEN,
  baselineWhen: 1791557128554,
  daemonEndpoint: true,
  isPinned: true,
  attachmentsOk: true,
  plaintextOk: true,
  pinnedOk: true,
  allowUnbackfilled: false,
}

describe('rebaseline-legacy', () => {
  it('reads a single-entry baseline and derives sha256 + when', () => {
    const dir = makeBaseline()
    const baseline = readBaseline(dir)
    expect(baseline.tag).toBe('0000_canonical-postgresql')
    expect(baseline.folderMillis).toBe(1791557128554)
    expect(baseline.hash).toBe(
      createHash('sha256').update('CREATE TABLE "x" ("id" integer);').digest('hex'),
    )
  })

  it('rejects a multi-entry journal', () => {
    expect(() => readBaseline(makeBaseline(1, 2))).toThrow(/exactly one entry/)
  })

  it('decides noop / apply / refuse', () => {
    expect(decideRebaseline(oldTip)).toEqual({ action: 'apply' })
    expect(decideRebaseline({ ...oldTip, rowCount: 61 })).toMatchObject({ action: 'refuse' })
    expect(decideRebaseline({ ...oldTip, lastWhen: 1 })).toMatchObject({ action: 'refuse' })
    expect(decideRebaseline({ ...oldTip, isPinned: false })).toMatchObject({ action: 'refuse' })
    expect(
      decideRebaseline({
        ...oldTip,
        attachmentsOk: false,
        attachmentsReason: 'legacyId exists',
      }),
    ).toMatchObject({ action: 'refuse', reason: /legacyId/ })
    expect(
      decideRebaseline({ ...oldTip, plaintextOk: false, plaintextReason: 'plaintext remains' }),
    ).toMatchObject({ action: 'refuse' })
    expect(
      decideRebaseline({ ...oldTip, pinnedOk: false, pinnedReason: '8 pinned missing' }),
    ).toMatchObject({ action: 'refuse' })
    expect(decideRebaseline({ ...oldTip, pinnedOk: false, allowUnbackfilled: true })).toEqual({
      action: 'apply',
    })
    expect(
      decideRebaseline({
        ...oldTip,
        rowCount: 1,
        lastWhen: 1791557128554,
        daemonEndpoint: false,
        isPinned: false,
      }),
    ).toEqual({ action: 'noop' })
  })

  it('parses CLI arguments', () => {
    expect(parseArgs(['--apply', '--drizzle-dir', '/x', '--allow-unbackfilled'])).toMatchObject({
      apply: true,
      drizzleDir: '/x',
      allowUnbackfilled: true,
    })
    expect(() => parseArgs(['--nope'])).toThrow(/unknown argument/)
  })
})
