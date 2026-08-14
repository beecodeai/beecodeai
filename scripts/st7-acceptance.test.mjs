import assert from 'node:assert/strict'
import { test } from 'node:test'
import { repositoryRoot } from './p2-acceptance/environment.mjs'
import {
  assertLedgerCoverage,
  enumeratePublicApiInventory,
  parseLedgerRows,
} from './st7-acceptance/inventory.mjs'

const expectedCliCounts = { server: 49, hybrid: 1, daemon: 12, local: 10 }

test('mechanical inventory enumerates every frozen ST-7 public surface', async () => {
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  assert.equal(inventory.cli.length, 72)
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(Object.groupBy(inventory.cli, (entry) => entry.kind)).map(([kind, entries]) => [
        kind,
        entries.length,
      ]),
    ),
    expectedCliCounts,
  )
  assert.equal(inventory.server.length, 80)
  assert.equal(inventory.daemon.length, 26)
  assert.equal(inventory.webapp.length, 71)
  assert.equal(new Set(inventory.all.map((entry) => entry.id)).size, inventory.all.length)
  assert(inventory.cli.some((entry) => entry.id === 'cli:upload.ts:attachment-download'))
  assert(inventory.cli.some((entry) => entry.id === 'cli:session.ts:session-context-usage'))
  assert(inventory.webapp.some((entry) => entry.id === 'webapp:attachment.ts:parseAttachmentRef'))
  assert(inventory.daemon.some((entry) => entry.id === 'daemon:runtimeWorker/messageCommitted'))
})

test('ledger coverage rejects missing, extra, duplicate, and invalid statuses', async () => {
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const rows = inventory.all.map((entry) => ({
    id: entry.id,
    status: '未验证',
    evidence: 'none',
  }))
  assert.doesNotThrow(() => assertLedgerCoverage(inventory, rows))
  assert.throws(() => assertLedgerCoverage(inventory, rows.slice(1)), /missing ledger row/)
  assert.throws(
    () => assertLedgerCoverage(inventory, [...rows, { ...rows[0], id: 'server:extra' }]),
    /extra ledger row/,
  )
  assert.throws(() => assertLedgerCoverage(inventory, [...rows, rows[0]]), /duplicate ledger row/)
  assert.throws(
    () => assertLedgerCoverage(inventory, [{ ...rows[0], status: '通过' }, ...rows.slice(1)]),
    /invalid ledger status/,
  )
})

test('ledger markdown parser only accepts explicit machine-readable rows', () => {
  assert.deepEqual(
    parseLedgerRows(`\n<!-- api-ledger-row {"id":"server:server/health","status":"production 真实通过","evidence":"ST7-server-health"} -->\n`),
    [
      {
        id: 'server:server/health',
        status: 'production 真实通过',
        evidence: 'ST7-server-health',
      },
    ],
  )
  assert.throws(
    () => parseLedgerRows('<!-- api-ledger-row {not-json} -->'),
    /invalid api ledger row JSON/,
  )
})

test('checked-in runtime ledger covers the current four-source inventory', async () => {
  const { readFile } = await import('node:fs/promises')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const markdown = await readFile(`${repositoryRoot}/docs/api-runtime-ledger.md`, 'utf8')
  assert.doesNotThrow(() => assertLedgerCoverage(inventory, parseLedgerRows(markdown)))
})
