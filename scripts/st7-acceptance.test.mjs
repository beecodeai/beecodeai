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

test('ST-7 report requires every mechanical CLI command exactly once', async () => {
  const { assertCompleteSt7Report } = await import('./st7-functional-acceptance.mjs')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const report = {
    sourceInventory: Object.fromEntries(
      ['cli', 'webapp', 'server', 'daemon'].map((surface) => [
        surface,
        inventory[surface].map((entry) => entry.id),
      ]),
    ),
    cliCommands: inventory.cli.map((entry) => ({ id: entry.id, ok: true })),
    governance: { ok: true },
    cleanup: { ok: true },
    secretScan: { ok: true },
  }
  assert.equal(assertCompleteSt7Report(report, inventory), report)
  assert.throws(
    () => assertCompleteSt7Report({ ...report, cliCommands: report.cliCommands.slice(1) }, inventory),
    /CLI report IDs do not match mechanical inventory/,
  )
  assert.throws(
    () =>
      assertCompleteSt7Report(
        { ...report, governance: { ok: false }, cliCommands: report.cliCommands },
        inventory,
      ),
    /governance, cleanup, and secret scan must pass/,
  )
})


test('compiled CLI parser accepts pretty-printed JSON output', async () => {
  const { parseCliJsonOutput } = await import('./st7-acceptance/cli-matrix.mjs')
  assert.deepEqual(parseCliJsonOutput('{\n  "items": []\n}'), { items: [] })
})

test('ST-7 driver composes production environment, CLI matrix, governance, and cleanup', async () => {
  const { runSt7FunctionalAcceptance } = await import('./st7-functional-acceptance.mjs')
  const inventory = await enumeratePublicApiInventory(repositoryRoot)
  const calls = []
  const environment = {
    root: '/tmp/st7-test-root',
    children: [],
    cleanup: async () => calls.push('cleanup'),
  }
  const result = await runSt7FunctionalAcceptance([], {
    options: { acceptanceEnvFile: '/tmp/acceptance.env', githubRepo: 'owner/repo' },
    acceptedEnvironment: { ACCEPTANCE_ANTHROPIC_API_KEY: 'fixture-secret' },
    network: { serverPort: 41001, daemonPort: 41002, webappPort: 41003 },
    gitSha: 'a'.repeat(40),
    inventory,
    startEnvironment: async () => environment,
    runGithubScenario: async () => ({ ok: true, evidence: { temporaryBase: {} } }),
    runCliMatrix: async () => inventory.cli.map((entry) => ({ id: entry.id, ok: true })),
    runGovernanceScenario: async () => ({ ok: true }),
    assertCleanup: async () => calls.push('assert-cleanup'),
    writeReport: false,
  })
  assert.equal(result.report.gitSha, 'a'.repeat(40))
  assert.equal(result.report.integrationBaseSha, 'f44b36479b9e97ca5e3890f350d0b98a0299e6c9')
  assert.deepEqual(calls, ['cleanup', 'assert-cleanup'])
  assert.equal(result.report.cliCommands.length, 72)
  assert.equal(result.report.secretScan.ok, true)
})
