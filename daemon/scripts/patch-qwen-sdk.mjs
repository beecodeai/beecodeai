import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

/**
 * Temporary upstream compatibility patch for @qwen-code/sdk@0.1.8, which was
 * still the latest official release when rechecked on 2026-08-29.
 *
 * Why this exists:
 * - A global npm install on Windows exposes qwen through a .cmd/.bat shim.
 * - Node's child_process.spawn cannot execute that shim directly with the SDK's
 *   current shell:false launch path (verified on Windows 11 as spawn EINVAL).
 * - Daemon resolves the shim to the package's real cli-entry.js, but the SDK
 *   otherwise launches a .js path with process.execPath. Daemon runs on Bun,
 *   while the external Qwen CLI is a Node product, so that would use the wrong
 *   interpreter.
 * - The SDK README documents node:<path-to-cli.js>, but the published 0.1.8
 *   resolver does not implement that form and treats it as a filesystem path.
 *
 * This patch adds only that documented resolver form. Keep the exact-version
 * and source-anchor checks fail-closed. Remove the patch only after an official
 * SDK release implements the same behavior and the Windows global npm
 * .cmd/.bat launch POC passes against the unmodified package.
 */
const EXPECTED_VERSION = '0.1.8'
const ANCHOR = 'if(t!==void 0&&t.trim()==="")throw new Error("Executable path cannot be empty");'
const NODE_PREFIX_HANDLER =
  'if(t?.startsWith("node:")){let e=t.slice(5);if(!e)throw new Error("node: executable path cannot be empty");return{command:"node",args:[e],type:"node",originalInput:t}}'

const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..')
const sdkDir = join(daemonDir, 'node_modules', '@qwen-code', 'sdk')
const packageJsonPath = join(sdkDir, 'package.json')
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'))

if (packageJson.version !== EXPECTED_VERSION) {
  throw new Error(
    `Unsupported @qwen-code/sdk version ${packageJson.version}; expected ${EXPECTED_VERSION}`,
  )
}

for (const relativePath of ['dist/index.mjs', 'dist/index.cjs']) {
  const path = join(sdkDir, relativePath)
  const source = await readFile(path, 'utf8')
  const patchedAnchor = `${ANCHOR}${NODE_PREFIX_HANDLER}`
  if (source.includes(patchedAnchor)) continue

  const occurrences = source.split(ANCHOR).length - 1
  if (occurrences !== 1) {
    throw new Error(
      `Cannot patch @qwen-code/sdk ${relativePath}: expected one executable resolver anchor, found ${occurrences}`,
    )
  }
  await writeFile(path, source.replace(ANCHOR, patchedAnchor))
}
