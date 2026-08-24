import { readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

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
