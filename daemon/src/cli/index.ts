#!/usr/bin/env node

/** Single-file CLI entry. Heavy business roles are loaded only after route selection. */

import { resolveEntryRoute } from './entry-router'
import { extractResultFile, writeCliResultFile } from './result-file'
import { runCli } from './run-cli'

async function main(): Promise<void> {
  const extracted = extractResultFile(process.argv.slice(2))
  const argv = extracted.argv
  const route = resolveEntryRoute(argv)
  if (route.kind === 'guard') {
    const { runGuardEntry } = await import('./guard-entry')
    await runGuardEntry(argv)
    return
  }
  if (route.kind === 'internal') {
    const { runInternal } = await import('./entry-programs')
    await runInternal(argv)
    return
  }
  const result = await runCli({
    argv,
    env: { ...process.env },
    cwd: process.cwd(),
    runDaemon: async (port) => {
      if (port !== undefined) process.env.PORT = port
      await import('../index')
    },
    fetch,
    stdout: process.stdout,
    stderr: process.stderr,
  })
  process.exitCode = result.exitCode
  if (extracted.path) {
    try {
      await writeCliResultFile(extracted.path, {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      })
    } catch (error) {
      console.error(`write result file failed: ${String(error)}`)
      process.exitCode = 1
    }
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
