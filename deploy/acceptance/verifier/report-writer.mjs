import { resolve } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from './evidence-writer.mjs'

function assertReport(report) {
  if (
    !report ||
    typeof report !== 'object' ||
    report.schemaVersion !== 2 ||
    typeof report.suiteVersion !== 'string' ||
    !report.suiteVersion ||
    typeof report.verifierRevision !== 'string' ||
    !report.verifierRevision ||
    !report.target ||
    typeof report.target !== 'object' ||
    typeof report.target.mode !== 'string' ||
    typeof report.target.targetId !== 'string' ||
    !report.target.targetId ||
    !['passed', 'failed', 'unavailable', 'invalid'].includes(report.status) ||
    !report.setup ||
    !['passed', 'failed', 'unavailable', 'invalid'].includes(report.setup.status) ||
    (report.setup.error !== undefined && typeof report.setup.error !== 'string') ||
    !report.summary ||
    !['passed', 'failed', 'unavailable', 'invalid', 'total'].every(
      (key) => Number.isSafeInteger(report.summary[key]) && report.summary[key] >= 0,
    ) ||
    typeof report.runtimeType !== 'string' ||
    !['quick', 'full'].includes(report.profile) ||
    typeof report.startedAt !== 'string' ||
    typeof report.endedAt !== 'string' ||
    !Array.isArray(report.cases)
  ) {
    throw new Error('Final report does not match schema version 2')
  }
  if (report.excludedScenarios !== undefined) {
    if (!Array.isArray(report.excludedScenarios)) {
      throw new Error('Final report excludedScenarios must be an array')
    }
    for (const excluded of report.excludedScenarios) {
      if (
        !excluded ||
        typeof excluded.name !== 'string' ||
        typeof excluded.reason !== 'string'
      ) {
        throw new Error('Final report contains an invalid excluded scenario')
      }
    }
  }
  for (const result of report.cases) {
    if (
      !result ||
      typeof result.name !== 'string' ||
      !['passed', 'failed', 'unavailable', 'invalid'].includes(result.status) ||
      typeof result.promptSubmitted !== 'boolean' ||
      typeof result.runtimeControlEntered !== 'boolean' ||
      !Number.isFinite(result.durationMs) ||
      result.durationMs < 0 ||
      (result.error !== undefined && typeof result.error !== 'string')
    ) {
      throw new Error('Final report contains an invalid case result')
    }
  }
  const actualSummary = { passed: 0, failed: 0, unavailable: 0, invalid: 0 }
  for (const result of report.cases) actualSummary[result.status] += 1
  if (
    report.summary.total !== report.cases.length ||
    !['passed', 'failed', 'unavailable', 'invalid'].every(
      (status) => report.summary[status] === actualSummary[status],
    )
  ) {
    throw new Error('Final report summary does not match case results')
  }
}

function markdownCell(value) {
  return String(value).replaceAll('|', '\\|').replaceAll('\n', ' ')
}

function renderMarkdown(report) {
  const lines = [
    '# BeeCodeAI Runtime Standard Test',
    '',
    `- Result: **${report.status.toUpperCase()}**`,
    `- Runtime: \`${report.runtimeType}\``,
    `- Profile: \`${report.profile}\``,
    `- Target: \`${report.target.targetId}\` (${report.target.mode})`,
    `- Verifier revision: \`${report.verifierRevision}\``,
    `- Setup: **${report.setup.status.toUpperCase()}**${report.setup.error ? ` — ${markdownCell(report.setup.error)}` : ''}`,
    `- Summary: ${report.summary.passed} passed, ${report.summary.failed} failed, ${report.summary.unavailable} unavailable, ${report.summary.invalid} invalid`,
  ]
  const excluded = report.excludedScenarios ?? []
  if (excluded.length > 0) {
    lines.push(
      `- Excluded: ${excluded.map((item) => markdownCell(`${item.name} (${item.reason})`)).join('; ')}`,
    )
  }
  lines.push(
    '',
    '| Case | Result | Prompt submitted | Runtime control entered | Duration |',
    '|---|---:|---:|---:|---:|',
  )
  for (const result of report.cases) {
    const outcome = result.error
      ? `${result.status} — ${markdownCell(result.error)}`
      : result.status
    lines.push(
      `| ${result.name} | ${outcome} | ${result.promptSubmitted ? 'yes' : 'no'} | ${result.runtimeControlEntered ? 'yes' : 'no'} | ${(result.durationMs / 1000).toFixed(1)}s |`,
    )
  }
  return `${lines.join('\n')}\n`
}

export async function writeFinalReport(reportRoot, report, { sensitiveValues = [] } = {}) {
  assertReport(report)
  const json = resolve(reportRoot, 'report.json')
  const markdown = resolve(reportRoot, 'report.md')
  await Promise.all([
    writeJsonAtomic(json, report, { sensitiveValues }),
    writeTextAtomic(markdown, renderMarkdown(report), { sensitiveValues }),
  ])
  return { json, markdown }
}
