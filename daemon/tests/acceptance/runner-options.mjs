/** Parse acceptance runner arguments without reading process state. */
export function parseAcceptanceArgs(args) {
  let mode = 'test'
  if (args.includes('--server') || args.includes('--mode=server')) mode = 'server'
  if (args.includes('--mode=webapp-e2e')) mode = 'webapp-e2e'

  const options = {
    mode,
    timeout: 120_000,
    skipWebapp: false,
    keepArtifacts: false,
    runtime: null,
    playwrightArgs: [],
  }
  for (const arg of args) {
    if (arg.startsWith('--timeout=')) options.timeout = Number.parseInt(arg.split('=')[1], 10)
    else if (arg === '--skip-webapp') options.skipWebapp = true
    else if (arg === '--keep-artifacts') options.keepArtifacts = true
    else if (arg.startsWith('--runtime=')) options.runtime = arg.split('=')[1]
    else if (!['--server', '--mode=server', '--mode=test', '--mode=webapp-e2e'].includes(arg)) {
      options.playwrightArgs.push(arg)
    }
  }
  return options
}

/** E2E runs own their temporary daemon resources unless debugging is requested. */
export function shouldCleanWebappE2eArtifacts(options) {
  return options.mode === 'webapp-e2e' && !options.keepArtifacts
}

export function hasFailedRuntime(results) {
  return results.some((result) => !result.ok)
}
