import { spawnSync } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

const buildId = process.env.BEECODEAI_BUILD_ID
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
if (!buildId) throw new Error('BEECODEAI_BUILD_ID is required')
if (!output) throw new Error('--output is required')
const outputPath = resolve(output)
// 生产镜像只运行 .js：.d.ts 与 source map 是开发期产物，镜像里没有消费者
//（运行时不带 --enable-source-maps）。显式关掉，deploy 之外的开发构建不受影响。
const result = spawnSync(
  npx,
  ['tsc', '--outDir', outputPath, '--declaration', 'false', '--sourceMap', 'false'],
  { stdio: 'inherit' },
)
if (result.status !== 0) process.exit(result.status ?? 1)
writeFileSync(
  resolve(outputPath, 'build-id.js'),
  `export const buildId = ${JSON.stringify(buildId)}\n`,
)
