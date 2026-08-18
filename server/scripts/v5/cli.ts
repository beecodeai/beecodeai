import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import type { V5ImportReport } from './import-types.js'

export function required(value: string | undefined, name: string): string {
  if (!value) throw new Error(`Missing required argument: --${name}`)
  return value
}

export function databaseUrl(): string {
  const value = process.env.BEECODEAI_SERVER_DATABASE_URL
  if (!value) throw new Error('BEECODEAI_SERVER_DATABASE_URL is required')
  return value
}

export function readReport(path: string): V5ImportReport {
  return JSON.parse(readFileSync(path, 'utf8')) as V5ImportReport
}

export { parseArgs }
