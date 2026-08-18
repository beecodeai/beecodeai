import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'

function run(executable: string, args: string[], env = process.env): void {
  const result = spawnSync(executable, args, { env, encoding: 'utf8' })
  if (result.status !== 0)
    throw new Error(`${basename(executable)} failed: ${(result.stderr || result.stdout).trim()}`)
}

function pgEnvironment(databaseUrl: string): NodeJS.ProcessEnv {
  const url = new URL(databaseUrl)
  if (url.protocol !== 'postgres:' && url.protocol !== 'postgresql:')
    throw new Error('BEECODEAI_SERVER_DATABASE_URL must be a PostgreSQL URL')
  const env = { ...process.env }
  delete env.BEECODEAI_SERVER_DATABASE_URL
  env.PGHOST = url.hostname
  env.PGPORT = url.port || '5432'
  env.PGUSER = decodeURIComponent(url.username)
  env.PGPASSWORD = decodeURIComponent(url.password)
  env.PGDATABASE = decodeURIComponent(url.pathname.slice(1))
  const sslmode = url.searchParams.get('sslmode')
  if (sslmode) env.PGSSLMODE = sslmode
  return env
}

function sha256(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

export function packageV5Import(options: {
  databaseUrl: string
  attachmentDir: string
  reportJson: string
  reportMarkdown: string
  outputDir: string
  pgDump: { executable: string; prefixArgs: string[]; outputFile?: string }
}): void {
  if (existsSync(options.outputDir) && readdirSync(options.outputDir).length > 0)
    throw new Error(`Output directory must be empty: ${options.outputDir}`)
  mkdirSync(options.outputDir, { recursive: true })
  const version = spawnSync(
    options.pgDump.executable,
    [...options.pgDump.prefixArgs, '--version'],
    { encoding: 'utf8' },
  )
  if (version.status !== 0 || !/PostgreSQL\) 17\./.test(version.stdout))
    throw new Error('Packaging requires PostgreSQL 17 pg_dump')

  const dumpPath = join(options.outputDir, 'beecodeai-v5-postgresql17.dump')
  const attachmentsPath = join(options.outputDir, 'beecodeai-v5-attachments.tar.gz')
  const reportJsonPath = join(options.outputDir, 'migration-report.json')
  const reportMarkdownPath = join(options.outputDir, 'migration-report.md')
  run(
    options.pgDump.executable,
    [
      ...options.pgDump.prefixArgs,
      '--format=custom',
      '--no-owner',
      '--no-acl',
      '--file',
      options.pgDump.outputFile ?? dumpPath,
    ],
    pgEnvironment(options.databaseUrl),
  )
  run('tar', ['-C', options.attachmentDir, '-czf', attachmentsPath, '.'])
  copyFileSync(options.reportJson, reportJsonPath)
  copyFileSync(options.reportMarkdown, reportMarkdownPath)

  const artifacts = [dumpPath, attachmentsPath, reportJsonPath, reportMarkdownPath]
  const manifest = artifacts.map((path) => `${sha256(path)}  ${basename(path)}`).join('\n')
  writeFileSync(join(options.outputDir, 'SHA256SUMS'), `${manifest}\n`)
}
