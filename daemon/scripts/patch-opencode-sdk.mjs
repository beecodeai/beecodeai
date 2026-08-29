import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Temporary upstream compatibility patch for @opencode-ai/sdk@1.18.21.
 *
 * OpenCodeRuntimeSession owns one persistent V1 SSE subscription and aborts it
 * during Runtime cleanup. The generated SDK client has two abort lifecycle
 * defects:
 * - reader.cancel() returns a Promise, so a synchronous try/catch around
 *   `void reader.cancel()` cannot consume a rejected cancellation Promise;
 * - an AbortError from reader.read() enters the generic connection retry
 *   backoff before the loop observes that the signal is already aborted.
 *
 * With the unmodified SDK under Bun, a normal abort was measured to wait about
 * three seconds, and a rejected reader.cancel() Promise becomes an unhandled
 * rejection. The same generated behavior was still present in the latest
 * package checked on 2026-08-29, @opencode-ai/sdk@1.18.25.
 *
 * This patch changes only SSE shutdown: consume the cancellation rejection and
 * stop retry handling once the caller has aborted. Keep the exact-version and
 * source-anchor checks fail-closed. Remove it only after an official SDK
 * release fixes both behaviors and the real-SDK close regression passes against
 * the unmodified package.
 */
const EXPECTED_VERSION = '1.18.21'
const CANCEL_ANCHOR = 'void reader.cancel();'
const CANCEL_REPLACEMENT = 'void reader.cancel().catch(() => undefined);'
const RETRY_ANCHOR = `catch (error) {
                // connection failed or aborted; retry after delay
                onSseError?.(error);`
const RETRY_REPLACEMENT = `catch (error) {
                if (signal.aborted)
                    break;
                // connection failed; retry after delay
                onSseError?.(error);`

const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sdkDir = join(daemonDir, 'node_modules', '@opencode-ai', 'sdk')
const packageJson = JSON.parse(await readFile(join(sdkDir, 'package.json'), 'utf8'))

if (packageJson.version !== EXPECTED_VERSION) {
  throw new Error(
    `Unsupported @opencode-ai/sdk version ${packageJson.version}; expected ${EXPECTED_VERSION}`,
  )
}

const path = join(sdkDir, 'dist', 'gen', 'core', 'serverSentEvents.gen.js')
let source = await readFile(path, 'utf8')

source = replaceOnce(source, CANCEL_ANCHOR, CANCEL_REPLACEMENT, 'SSE reader cancellation')
source = replaceOnce(source, RETRY_ANCHOR, RETRY_REPLACEMENT, 'aborted SSE retry')

await writeFile(path, source)

function replaceOnce(source, anchor, replacement, label) {
  if (source.includes(replacement)) return source
  const occurrences = source.split(anchor).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `Cannot patch @opencode-ai/sdk ${label}: expected one anchor, found ${occurrences}`,
    )
  }
  return source.replace(anchor, replacement)
}
