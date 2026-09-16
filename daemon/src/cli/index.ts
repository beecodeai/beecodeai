#!/usr/bin/env node

/** Single-file CLI entry. Heavy business roles are loaded only after route selection. */

import { resolveEntryRoute } from './entry-router'
import { runCli } from './run-cli'

async function main(): Promise<void> {
  const argv = process.argv.slice(2)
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
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
