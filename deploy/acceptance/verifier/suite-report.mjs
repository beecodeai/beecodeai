/**
 * 批量 L2 汇总报告：一次构建 + 一次环境跑完一批引擎后，daily 脚本读这一份。
 *
 * 每个引擎仍有自己的 report.json / report.md（在 `<批量目录>/<runtime>/`），
 * suite 只是把它们聚合成一份可判定的结论，不复制用例证据。
 */
import { resolve } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from './evidence-writer.mjs'

const STATUSES = ['passed', 'failed', 'unavailable', 'invalid']

const STATUS_PRIORITY = Object.freeze({
  passed: 0,
  failed: 1,
  unavailable: 2,
  invalid: 3,
})

export function aggregateSuiteStatus(statuses) {
  return statuses.reduce(
    (current, status) => (STATUS_PRIORITY[status] > STATUS_PRIORITY[current] ? status : current),
    'passed',
  )
}

/**
 * 退出码：invalid/unavailable 是环境或用法问题（3），failed 是引擎不兼容（1）。
 * 与单引擎 CLI 的既有约定一致，daily 脚本按状态而不是退出码下结论。
 */
export function suiteExitCode(status) {
  if (status === 'passed') return 0
  return status === 'failed' ? 1 : 3
}

function assertSuite(suite) {
  if (
    !suite ||
    typeof suite !== 'object' ||
    suite.schemaVersion !== 1 ||
    typeof suite.batchId !== 'string' ||
    !suite.batchId ||
    typeof suite.verifierRevision !== 'string' ||
    !suite.verifierRevision ||
    !['quick', 'full'].includes(suite.profile) ||
    !STATUSES.includes(suite.status) ||
    typeof suite.environmentFailed !== 'boolean' ||
    typeof suite.startedAt !== 'string' ||
    typeof suite.endedAt !== 'string' ||
    !Number.isFinite(suite.durationMs) ||
    suite.durationMs < 0 ||
    !Array.isArray(suite.runtimes) ||
    suite.runtimes.length === 0
  ) {
    throw new Error('L2 suite does not match schema version 1')
  }
  for (const entry of suite.runtimes) {
    if (
      !entry ||
      typeof entry !== 'object' ||
      typeof entry.runtimeType !== 'string' ||
      !entry.runtimeType ||
      !STATUSES.includes(entry.status) ||
      !STATUSES.includes(entry.setup?.status) ||
      (entry.setup.error !== undefined && typeof entry.setup.error !== 'string') ||
      typeof entry.aborted !== 'boolean' ||
      !Number.isFinite(entry.durationMs) ||
      entry.durationMs < 0 ||
      (entry.reportJsonPath !== undefined && typeof entry.reportJsonPath !== 'string') ||
      (entry.reportMarkdownPath !== undefined && typeof entry.reportMarkdownPath !== 'string') ||
      (entry.testedVersion !== undefined && typeof entry.testedVersion !== 'string') ||
      (entry.error !== undefined && typeof entry.error !== 'string')
    ) {
      throw new Error('L2 suite contains an invalid runtime entry')
    }
  }
  const actual = aggregateSuiteStatus(suite.runtimes.map((entry) => entry.status))
  if (suite.status !== actual) throw new Error('L2 suite status does not match its entries')
}

function cell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll(/\s+/g, ' ')
}

export function renderSuiteMarkdown(suite) {
  const lines = [
    '# BeeCodeAI L2 批量报告',
    '',
    `- Result: **${suite.status.toUpperCase()}**`,
    `- Batch: \`${suite.batchId}\``,
    `- Profile: \`${suite.profile}\``,
    `- Verifier revision: \`${suite.verifierRevision}\``,
    `- Runtimes: ${suite.runtimes.length}`,
    `- Duration: ${(suite.durationMs / 1000).toFixed(1)}s`,
    ...(suite.environmentFailed ? ['- Environment: **exited unexpectedly**'] : []),
    '',
    '| Runtime | Result | Setup | Duration | Report |',
    '|---|---|---|---:|---|',
  ]
  for (const entry of suite.runtimes) {
    const setup = entry.setup.error
      ? `${entry.setup.status} — ${cell(entry.setup.error)}`
      : entry.setup.status
    const result = entry.error ? `${entry.status} — ${cell(entry.error)}` : entry.status
    const report = entry.reportMarkdownPath ? `\`${entry.reportMarkdownPath}\`` : '—'
    lines.push(
      `| ${entry.runtimeType} | ${result} | ${setup} | ${(entry.durationMs / 1000).toFixed(1)}s | ${report} |`,
    )
  }
  return `${lines.join('\n')}\n`
}

export async function writeSuiteReport(batchRoot, suite, { sensitiveValues = [] } = {}) {
  assertSuite(suite)
  const json = resolve(batchRoot, 'suite.json')
  const markdown = resolve(batchRoot, 'suite.md')
  await Promise.all([
    writeJsonAtomic(json, suite, { sensitiveValues }),
    writeTextAtomic(markdown, renderSuiteMarkdown(suite), { sensitiveValues }),
  ])
  return { json, markdown }
}
