import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseDeploymentArg } from '../../deploy/deployment-code.mjs'

const webappRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const buildId = process.env.BEECODEAI_BUILD_ID
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
if (!buildId || !/^\d{14}-[0-9a-f]{12}$/.test(buildId)) {
  throw new Error('BEECODEAI_BUILD_ID must be YYYYMMDDHHMMSS-12hex')
}
if (!output) throw new Error('--output is required')
const deployment = parseDeploymentArg(process.argv)
process.env.BEECODEAI_APP_ENV = deployment

const outputPath = resolve(output)
const webOutput = join(webappRoot, 'dist')
const androidBuild = join(webappRoot, 'android', 'app', 'build')
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx'
const gradle = process.platform === 'win32' ? 'gradlew.bat' : './gradlew'

function run(command, args, cwd = webappRoot) {
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
    stdio: 'inherit',
  })
  if (result.status !== 0) process.exit(result.status ?? 1)
}

rmSync(webOutput, { recursive: true, force: true })
rmSync(androidBuild, { recursive: true, force: true })
rmSync(outputPath, { recursive: true, force: true })

run(npm, ['run', 'build:production', '--', '--output', webOutput])
run(npx, ['cap', 'sync', 'android'])
run(
  gradle,
  ['clean', 'assembleProdDebug', 'assembleDevDebug', `-PbeecodeaiDeployment=${deployment}`],
  join(webappRoot, 'android'),
)

mkdirSync(outputPath, { recursive: true })
for (const [name, source] of [
  ['prod.apk', join(androidBuild, 'outputs', 'apk', 'prod', 'debug', 'app-prod-debug.apk')],
  ['dev.apk', join(androidBuild, 'outputs', 'apk', 'dev', 'debug', 'app-dev-debug.apk')],
]) {
  copyFileSync(source, join(outputPath, name))
  console.log(`Android APK: ${join(outputPath, name)}`)
}
