import { resolve } from 'node:path'
import { openDatabase } from '../src/db/database.js'
import { databaseUrl, parseArgs, readReport, required } from './v5/cli.js'
import { packageV5Import } from './v5/package.js'
import { verifyPackagedTarget } from './v5/verify-postgres.js'

const { values } = parseArgs({
  options: {
    attachments: { type: 'string' },
    report: { type: 'string' },
    markdown: { type: 'string' },
    output: { type: 'string' },
    'pg-dump': { type: 'string' },
    'pg-client-image': { type: 'string', default: 'postgres:17-bookworm' },
  },
})
const attachmentDir = required(values.attachments, 'attachments')
const reportPath = required(values.report, 'report')
const report = readReport(reportPath)
const outputDir = resolve(required(values.output, 'output'))
const url = databaseUrl()
const target = await openDatabase(url)
try {
  await verifyPackagedTarget({ target: target.orm, attachmentDir, report })
} finally {
  await target.close()
}
packageV5Import({
  databaseUrl: url,
  attachmentDir,
  reportJson: reportPath,
  reportMarkdown: required(values.markdown, 'markdown'),
  outputDir,
  pgDump: values['pg-dump']
    ? { executable: values['pg-dump'], prefixArgs: [] }
    : {
        executable: 'docker',
        prefixArgs: [
          'run',
          '-i',
          '--user',
          `${process.getuid?.() ?? 0}:${process.getgid?.() ?? 0}`,
          '--rm',
          '--network',
          'host',
          '-v',
          `${outputDir}:/output`,
          '-e',
          'PGHOST',
          '-e',
          'PGPORT',
          '-e',
          'PGUSER',
          '-e',
          'PGPASSWORD',
          '-e',
          'PGDATABASE',
          '-e',
          'PGSSLMODE',
          required(values['pg-client-image'], 'pg-client-image'),
          'pg_dump',
        ],
        outputFile: '/output/beecodeai-v5-postgresql17.dump',
      },
})
console.log('Delivery package created successfully')
