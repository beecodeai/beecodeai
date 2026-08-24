import { resolve } from 'node:path'
import { writeJsonAtomic, writeTextAtomic } from './evidence-writer.mjs'

function assertReport(report) {
  if (
    !report ||
    typeof report !== 'object' ||
    report.schemaVersion !== 1 ||
    typeof report.suiteVersion !== 'string' ||
    !report.suiteVersion ||
    typeof report.verifierRevision !== 'string' ||
    !report.verifierRevision ||
    !report.target ||
    typeof report.target !== 'object' ||
    typeof report.target.mode !== 'string' ||
    typeof report.target.targetId !== 'string' ||
    !report.target.targetId ||
    !['passed', 'failed'].includes(report.status) ||
    typeof report.runtimeType !== 'string' ||
    !['quick', 'full'].includes(report.profile) ||
    typeof report.startedAt !== 'string' ||
    typeof report.endedAt !== 'string' ||
    !Array.isArray(report.cases)
  ) {
    throw new Error('Final report does not match schema version 1')
  }
  for (const result of report.cases) {
    if (
      !result ||
      typeof result.name !== 'string' ||
      !['passed', 'failed'].includes(result.status) ||
      !Number.isFinite(result.durationMs) ||
      result.durationMs < 0 ||
      (result.error !== undefined && typeof result.error !== 'string')
    ) {
      throw new Error('Final report contains an invalid case result')
    }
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
    '',
    '| Case | Result | Duration |',
    '|---|---:|---:|',
  ]
  for (const result of report.cases) {
    const outcome = result.error
      ? `${result.status} — ${markdownCell(result.error)}`
      : result.status
    lines.push(`| ${result.name} | ${outcome} | ${(result.durationMs / 1000).toFixed(1)}s |`)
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
