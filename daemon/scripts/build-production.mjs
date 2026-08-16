import { spawnSync } from 'node:child_process'
import { rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const buildId = process.env.BEECODEAI_BUILD_ID
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
if (!buildId) throw new Error('BEECODEAI_BUILD_ID is required')
if (!output) throw new Error('--output is required')
const outputPath = resolve(output)
for (const [command, args] of [
  [npx, ['tsc', '--outDir', outputPath]],
  [npx, ['tsc-alias', '-f', '-fe', '.js', '--outDir', outputPath]],
]) {
  const result = spawnSync(command, args, { stdio: 'inherit' })
  if (result.status !== 0) process.exit(result.status ?? 1)
}
writeFileSync(
  resolve(outputPath, 'build-id.js'),
  `export const buildId = ${JSON.stringify(buildId)}\n`,
)
rmSync(resolve(outputPath, 'build-id.js.map'), { force: true })
