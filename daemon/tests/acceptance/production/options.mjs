import { isAbsolute } from 'node:path'
import { assertManagedRuntimeType } from '../../../src/runtime/managed-runtime-manifest.ts'

/** Parse the production acceptance CLI without reading process state. */
export function parseProductionAcceptanceArgs(args, { diagnostic }) {
  let envFile = null
  let runtime = null

  for (const arg of args) {
    if (arg.startsWith('--env-file=')) {
      if (envFile !== null) throw new Error('--env-file must be provided exactly once')
      envFile = arg.slice('--env-file='.length)
      continue
    }
    if (arg.startsWith('--runtime=')) {
      if (!diagnostic) throw new Error('--runtime is not allowed in formal acceptance')
      if (runtime !== null) throw new Error('--runtime must be provided exactly once')
      runtime = arg.slice('--runtime='.length)
      continue
    }
    if (['--skip-webapp', '--keep-artifacts'].includes(arg) || arg.startsWith('--mode=')) {
      throw new Error(`${arg} is not allowed in formal acceptance`)
    }
    throw new Error(`Unknown production acceptance option: ${arg}`)
  }

  if (!envFile) throw new Error('--env-file is required')
  if (!isAbsolute(envFile)) throw new Error('--env-file must be an absolute path')
  if (diagnostic) {
    if (!runtime) throw new Error('--runtime is required in diagnostic mode')
    assertManagedRuntimeType(runtime)
  }

  return { diagnosticOnly: diagnostic, envFile, runtime }
}
