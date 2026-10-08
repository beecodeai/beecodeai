import { runDaemonContinuation } from './daemon-continuation.mjs'

export const name = 'daemon-crash-continuation'

export function run(context, prompts) {
  return runDaemonContinuation(context, prompts, 'crash', name)
}