import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
