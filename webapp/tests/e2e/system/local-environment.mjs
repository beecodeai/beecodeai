import process from 'node:process'
import { pathToFileURL } from 'node:url'
import { runLocalAcceptance } from '../../../../deploy/acceptance/environment/local-environment.mjs'

export * from '../../../../deploy/acceptance/environment/public.mjs'

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (isMain) {
  runLocalAcceptance().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
}
