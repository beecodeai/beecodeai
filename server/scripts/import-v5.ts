import Database from 'better-sqlite3'
import { openDatabase } from '../src/db/database.js'
import { databaseUrl, parseArgs, required } from './v5/cli.js'
import { runV5Import } from './v5/import-postgres.js'
import { writeReports } from './v5/report.js'
import { verifyV5Import } from './v5/verify-postgres.js'

const { values } = parseArgs({
  options: {
    snapshot: { type: 'string' },
    uploads: { type: 'string', multiple: true },
    attachments: { type: 'string' },
    'computer-name': { type: 'string' },
    report: { type: 'string' },
    markdown: { type: 'string' },
  },
})
const snapshot = required(values.snapshot, 'snapshot')
const uploads = values.uploads ?? []
if (uploads.length === 0) throw new Error('Missing required argument: --uploads')
const attachmentDir = required(values.attachments, 'attachments')
const computerName = required(values['computer-name'], 'computer-name')
const reportPath = required(values.report, 'report')
const markdownPath = required(values.markdown, 'markdown')
const source = new Database(snapshot, { readonly: true, fileMustExist: true })
const target = await openDatabase(databaseUrl())
try {
  const report = await runV5Import({
    source,
    target: target.orm,
    computerName,
    uploadsDirs: uploads,
    attachmentDir,
  })
  await verifyV5Import({
    source,
    target: target.orm,
    attachmentDir,
    computerName,
    report,
    now: report.importedAt,
  })
  writeReports(report, reportPath, markdownPath)
  console.log(`Import and verification completed; report written to ${reportPath}`)
} finally {
  source.close()
  await target.close()
}
