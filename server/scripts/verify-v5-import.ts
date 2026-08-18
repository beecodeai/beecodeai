import Database from 'better-sqlite3'
import { openDatabase } from '../src/db/database.js'
import { databaseUrl, parseArgs, readReport, required } from './v5/cli.js'
import { verifyPackagedTarget, verifyV5Import } from './v5/verify-postgres.js'

const { values } = parseArgs({
  options: {
    snapshot: { type: 'string' },
    attachments: { type: 'string' },
    report: { type: 'string' },
    'target-only': { type: 'boolean', default: false },
  },
})
const attachmentDir = required(values.attachments, 'attachments')
const report = readReport(required(values.report, 'report'))
const target = await openDatabase(databaseUrl())
try {
  if (values['target-only'])
    await verifyPackagedTarget({ target: target.orm, attachmentDir, report })
  else {
    const snapshot = required(values.snapshot, 'snapshot')
    const source = new Database(snapshot, { readonly: true, fileMustExist: true })
    try {
      await verifyV5Import({
        source,
        target: target.orm,
        attachmentDir,
        computerName: report.computerName,
        report,
        now: report.importedAt,
      })
    } finally {
      source.close()
    }
  }
  console.log('Verification completed successfully')
} finally {
  await target.close()
}
