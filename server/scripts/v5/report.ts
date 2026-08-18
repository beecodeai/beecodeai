import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import type { V5ImportReport } from './import-types.js'

export function reportMarkdown(report: V5ImportReport): string {
  const lines = [
    '# BeeCodeAI V5 → PostgreSQL 17 迁移报告',
    '',
    `- 导入时间：${new Date(report.importedAt).toISOString()}`,
    `- Computer：${report.computerName} (#${report.computerId})`,
    '',
    '## 行数对账',
    '',
    '| 表 | 源行数 | 导入 | 丢弃 |',
    '| --- | ---: | ---: | ---: |',
  ]
  for (const row of report.tables)
    lines.push(`| ${row.table} | ${row.source} | ${row.imported} | ${row.dropped} |`)
  for (const [table, row] of [
    ['agents', report.agents],
    ['taskEvents', report.taskEvents],
    ['sessions', report.sessions],
  ] as const)
    lines.push(`| ${table} | ${row.source} | ${row.imported} | ${row.dropped} |`)
  lines.push(
    '',
    '## 映射与附件',
    '',
    `- repo 补桩：${report.stubRepos.length}`,
    `- author 墓碑：${report.deadAuthors.length}`,
    `- 名称消歧：${report.renamedNames.length}`,
    `- 丢弃死凭证引用：${report.droppedCredentialRefs.length}`,
    `- 丢弃 agentChanges 条目：${report.droppedAgentChanges}`,
    `- mention 重写：${report.mentions.rewritten}`,
    `- mention 保留未映射：${report.mentions.keptUnmapped}`,
    `- 附件：found=${report.attachments.filesFound}, imported=${report.attachments.imported}, orphan=${report.attachments.orphans}, missing=${report.attachments.missing}`,
    '',
  )
  return `${lines.join('\n')}\n`
}

export function writeReports(report: V5ImportReport, jsonPath: string, markdownPath: string): void {
  mkdirSync(dirname(jsonPath), { recursive: true })
  mkdirSync(dirname(markdownPath), { recursive: true })
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`)
  writeFileSync(markdownPath, reportMarkdown(report))
}
