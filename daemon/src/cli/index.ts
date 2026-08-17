#!/usr/bin/env node
/** Single-file CLI entry. Heavy business roles are loaded only after route selection. */

import { resolveEntryRoute } from './entry-router'

const argv = process.argv.slice(2)
const route = resolveEntryRoute(argv)

async function main(): Promise<void> {
  switch (route.kind) {
    case 'guard': {
      const { runGuardEntry } = await import('./guard-entry')
      await runGuardEntry(argv)
      return
    }
    case 'root-cli': {
      const { runRootCli } = await import('./entry-programs')
      await runRootCli(argv)
      return
    }
    case 'public-command': {
      const { runPublicCommand } = await import('./entry-programs')
      await runPublicCommand(route.command, argv)
      return
    }
    case 'internal': {
      const { runInternal } = await import('./entry-programs')
      await runInternal(argv)
    }
  }
}

main().catch((error: unknown) => {
  console.error(error)
  process.exitCode = 1
})
