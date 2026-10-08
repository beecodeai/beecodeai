import { runDaemonContinuation } from './daemon-continuation.mjs'

export const name = 'daemon-graceful-continuation'

export function run(context, prompts) {
  return runDaemonContinuation(context, prompts, 'graceful', name)
}