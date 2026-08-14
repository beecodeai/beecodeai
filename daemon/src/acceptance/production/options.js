// @ts-check
import { isAbsolute } from 'node:path'
import { assertManagedRuntimeType } from '../../runtime/managed-runtime-manifest.js'

/** @typedef {{diagnosticOnly: boolean, envFile: string, runtime: import('../../runtime/managed-runtime-manifest.js').ManagedRuntimeType | null}} ProductionAcceptanceOptions */

/** @param {string[]} args @param {{diagnostic: boolean}} mode @returns {ProductionAcceptanceOptions} */
export function parseProductionAcceptanceArgs(args, { diagnostic }) {
  /** @type {string | null} */
  let envFile = null
  /** @type {string | null} */
  let runtime = null

  for (const arg of args) {
    if (arg.startsWith('--acceptance-env-file=')) {
      if (envFile !== null) throw new Error('--acceptance-env-file must be provided exactly once')
      envFile = arg.slice('--acceptance-env-file='.length)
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

  if (!envFile) throw new Error('--acceptance-env-file is required')
  if (!isAbsolute(envFile)) throw new Error('--acceptance-env-file must be an absolute path')
  if (diagnostic) {
    if (!runtime) throw new Error('--runtime is required in diagnostic mode')
    assertManagedRuntimeType(runtime)
  }

  return {
    diagnosticOnly: diagnostic,
    envFile,
    runtime:
      /** @type {import('../../runtime/managed-runtime-manifest.js').ManagedRuntimeType | null} */ (
        runtime
      ),
  }
}
