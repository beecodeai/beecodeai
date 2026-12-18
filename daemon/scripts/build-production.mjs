import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// 版本唯一来源是仓库根的 .mise.toml，读取器在 deploy；跨模块只走 CLI（不 import）。
const readBunVersion = (repoRoot) =>
  execFileSync(process.execPath, [join(repoRoot, 'deploy/tool-versions.mjs'), '--print', 'bun'], {
    encoding: 'utf8',
  }).trim()

const daemonRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const repositoryRoot = dirname(daemonRoot)
const buildId = process.env.BEECODEAI_BUILD_ID
const outputIndex = process.argv.indexOf('--output')
const output = outputIndex >= 0 ? process.argv[outputIndex + 1] : undefined
// 手机服务端版不编译原生二进制：daemon 以 JS bundle 形式跑在运行时自带的 bun 上。
const bundleIndex = process.argv.indexOf('--bundle-dir')
const bundleDir = bundleIndex >= 0 ? process.argv[bundleIndex + 1] : undefined
const requestedTargets = []
for (let index = 2; index < process.argv.length; index += 1) {
  if (process.argv[index] === '--output' || process.argv[index] === '--bundle-dir') {
    index += 1
    continue
  }
  if (process.argv[index] !== '--target' || !process.argv[index + 1]) {
    throw new Error(`Unknown argument: ${process.argv[index]}`)
  }
  requestedTargets.push(process.argv[index + 1])
  index += 1
}
if (!buildId) throw new Error('BEECODEAI_BUILD_ID is required')
if (!/^\d{14}-[0-9a-f]{12}$/.test(buildId)) throw new Error(`Invalid Build ID: ${buildId}`)
if (!output && !bundleDir) throw new Error('--output is required')
if (bundleDir && !bundleDir.trim()) throw new Error('--bundle-dir needs a directory')
if (bundleDir && output) throw new Error('--output and --bundle-dir are mutually exclusive')

const bunVersion = execFileSync('bun', ['--version'], { encoding: 'utf8' }).trim()
const pinnedBunVersion = readBunVersion(repositoryRoot)
if (bunVersion !== pinnedBunVersion) {
  throw new Error(`Bun ${pinnedBunVersion} is required, received ${bunVersion}`)
}
function resolveGitSha() {
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim()
    if (/^[0-9a-f]{40}$/.test(sha)) return sha
  } catch {
    // 无 .git（源码 tarball）：读 export-subst 展开的 git-commit.txt。
  }
  let raw = ''
  try {
    raw = readFileSync(join(repositoryRoot, 'git-commit.txt'), 'utf8')
  } catch {
    // 文件不存在，下面统一报错。
  }
  const match = /[0-9a-f]{40}/.exec(raw)
  if (match) return match[0]
  throw new Error(
    'Cannot resolve Git commit: no .git and git-commit.txt has no expanded commit hash',
  )
}

const gitSha = resolveGitSha()
if (!gitSha.startsWith(buildId.slice(-12))) {
  throw new Error(`Build ID Git suffix does not match HEAD: ${buildId} / ${gitSha}`)
}

function installedVersion(packageName) {
  const path = join(daemonRoot, 'node_modules', ...packageName.split('/'), 'package.json')
  return JSON.parse(readFileSync(path, 'utf8')).version
}

const buildEnvironment = {
  ...process.env,
  BEECODEAI_BUILD_ID: buildId,
  BEECODEAI_BUILD_GIT_SHA: gitSha,
  BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION: installedVersion('@anthropic-ai/claude-agent-sdk'),
}

const piRuntimeSources = [
  'src/runtime/pi/worker-adapter.ts',
  'src/runtime/pi/PiRuntimeSession.ts',
  'src/runtime/pi/config.ts',
  'src/runtime/pi/rpc-client.ts',
]
const forbiddenPiSdkPatterns = ['@earendil-works/pi-coding-agent']
for (const source of piRuntimeSources) {
  const contents = readFileSync(join(daemonRoot, source), 'utf8')
  const forbidden = forbiddenPiSdkPatterns.filter((pattern) => contents.includes(pattern))
  if (forbidden.length > 0) {
    throw new Error(
      `Pi must run as an external product; forbidden embedded SDK import in ${source}: ${forbidden.join(', ')}`,
    )
  }
}

const forbiddenBinaryStrings = [
  'claude-api-key-helper.mjs',
  'runtime/worker/worker-entry.js',
  'runtime/worker/worker-gate-entry.js',
  'node --eval',
]

const requiredInputs = [
  'src/cli/index.ts',
  'src/services/system-prompt.md',
  'src/services/first-prompt.md',
  'src/runtime/worker/worker-entry.ts',
  'src/runtime/worker/worker-gate-entry.ts',
  'src/runtime/claude/worker-adapter.ts',
  'src/runtime/codex/worker-adapter.ts',
  'src/runtime/opencode/worker-adapter.ts',
  'src/runtime/codebuddy/worker-adapter.ts',
  'src/runtime/goose/worker-adapter.ts',
  'src/runtime/mimo/worker-adapter.ts',
  'src/runtime/qwencode/worker-adapter.ts',
  'src/runtime/kimicode/worker-adapter.ts',
  'src/runtime/deepseekharness/worker-adapter.ts',
  'src/runtime/pi/worker-adapter.ts',
  'src/runtime/antigravity/worker-adapter.ts',
  'node_modules/@anthropic-ai/claude-agent-sdk/',
  'node_modules/codex-app-server-client/',
  'node_modules/@agentclientprotocol/sdk/',
  'node_modules/@opencode-ai/sdk/',
  'node_modules/@opencode/client/',
  'node_modules/@tencent-ai/agent-sdk/',
  'node_modules/@qwen-code/sdk/',
]

function inspectMetafile(path) {
  const metafile = JSON.parse(readFileSync(path, 'utf8'))
  const inputs = Object.keys(metafile.inputs).map((input) => input.replaceAll('\\', '/'))
  const missingInputs = requiredInputs.filter(
    (required) => !inputs.some((input) => input.includes(required)),
  )
  const forbiddenInputs = inputs.filter((input) => {
    if (/\.(?:node|wasm)$/.test(input)) return true
    if (input.includes('node_modules/better-sqlite3/')) return true
    if (input.includes('node_modules/ccusage/')) return true
    if (input.includes('node_modules/@botiverse/kimi-code-sdk/')) return true
    if (input.includes('node_modules/@moonshot-ai/kimi-code/')) return true
    if (input.includes('claude-api-key-helper.mjs')) return true
    if (input.includes('@earendil-works/pi-coding-agent/')) return true
    if (/node_modules\/.*\/(?:cli|bin)(?:\/|\.(?:js|mjs|cjs)$)/.test(input)) {
      return true
    }
    return false
  })
  if (missingInputs.length > 0) {
    throw new Error(`Required Bun inputs are missing: ${missingInputs.join(', ')}`)
  }
  if (forbiddenInputs.length > 0) {
    throw new Error(`Forbidden Bun inputs: ${forbiddenInputs.join(', ')}`)
  }
  return { inputCount: inputs.length, requiredInputs, forbiddenInputs }
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex')
}

if (bundleDir) {
  const target = resolve(bundleDir)
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  // metafile 只用于审计，产物目录里不能留（会一起打进 APK）。
  const metafile = join(target, 'bundle.metafile.json')
  const result = spawnSync(
    'bun',
    [
      'build',
      '--splitting',
      '--minify',
      '--target=bun',
      `--define=process.env.BEECODEAI_BUILD_ID=${JSON.stringify(buildId)}`,
      `--define=process.env.BEECODEAI_BUILD_GIT_SHA=${JSON.stringify(gitSha)}`,
      `--define=process.env.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION=${JSON.stringify(
        buildEnvironment.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION,
      )}`,
      `--metafile=${metafile}`,
      `--outdir=${target}`,
      'src/cli/index.ts',
    ],
    { cwd: daemonRoot, env: buildEnvironment, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  const bundle = inspectMetafile(metafile)
  rmSync(metafile, { force: true })
  console.log(`[daemon] android JS bundle: ${target} (inputs ${bundle.inputCount})`)
  process.exit(0)
}

const outputPath = resolve(output)
rmSync(outputPath, { recursive: true, force: true })
mkdirSync(outputPath, { recursive: true })

const allBuildTargets = {
  'linux-x64': {
    platform: 'linux',
    architecture: 'x64',
    bunTarget: 'bun-linux-x64',
    extension: '',
  },
  'linux-arm64': {
    platform: 'linux',
    architecture: 'arm64',
    bunTarget: 'bun-linux-arm64',
    extension: '',
  },
  'macos-arm64': {
    platform: 'darwin',
    architecture: 'arm64',
    bunTarget: 'bun-darwin-arm64',
    extension: '',
  },
  'macos-x64': {
    platform: 'darwin',
    architecture: 'x64',
    bunTarget: 'bun-darwin-x64',
    extension: '',
  },
  'windows-x64': {
    platform: 'windows',
    architecture: 'x64',
    bunTarget: 'bun-windows-x64',
    extension: '.exe',
  },
}
const selectedTargetNames =
  requestedTargets.length > 0 ? requestedTargets : Object.keys(allBuildTargets)
if (new Set(selectedTargetNames).size !== selectedTargetNames.length) {
  throw new Error('Duplicate --target value')
}
const buildTargets = selectedTargetNames.map((name) => {
  const target = allBuildTargets[name]
  if (!target) throw new Error(`Unsupported target: ${name}`)
  return target
})

for (const { platform, architecture, bunTarget, extension } of buildTargets) {
  const target = bunTarget
  const binary = join(outputPath, `beecodeai-${platform}-${architecture}${extension}`)
  const metafile = join(outputPath, `beecodeai-${platform}-${architecture}.metafile.json`)
  const result = spawnSync(
    'bun',
    [
      'build',
      '--compile',
      '--splitting',
      '--minify',
      `--target=${target}`,
      '--no-compile-autoload-dotenv',
      '--no-compile-autoload-bunfig',
      '--no-compile-autoload-package-json',
      `--define=process.env.BEECODEAI_BUILD_ID=${JSON.stringify(buildId)}`,
      `--define=process.env.BEECODEAI_BUILD_GIT_SHA=${JSON.stringify(gitSha)}`,
      `--define=process.env.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION=${JSON.stringify(
        buildEnvironment.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION,
      )}`,
      `--metafile=${metafile}`,
      `--outfile=${binary}`,
      'src/cli/index.ts',
    ],
    { cwd: daemonRoot, env: buildEnvironment, stdio: 'inherit' },
  )
  if (result.error) throw result.error
  if (result.status !== 0) process.exit(result.status ?? 1)
  if (platform !== 'windows') chmodSync(binary, 0o755)

  const signature = {
    status: platform === 'darwin' ? 'not-signed' : 'not-applicable',
  }

  const hostPlatform = process.platform === 'win32' ? 'windows' : process.platform
  const hostExecutionVerified =
    platform === hostPlatform && architecture === process.arch
      ? (() => {
          const smoke = spawnSync(binary, ['--version'], { encoding: 'utf8' })
          if (smoke.error) throw smoke.error
          if (smoke.status !== 0) {
            throw new Error(
              `Host execution verification failed for ${binary}: ${smoke.stderr || smoke.stdout}`,
            )
          }
          return true
        })()
      : false

  const bundle = inspectMetafile(metafile)
  const binaryContents = readFileSync(binary)
  const matchedForbiddenStrings = forbiddenBinaryStrings.filter((value) =>
    binaryContents.includes(Buffer.from(value)),
  )
  if (matchedForbiddenStrings.length > 0) {
    throw new Error(`Forbidden legacy assets in ${binary}: ${matchedForbiddenStrings.join(', ')}`)
  }
  const audit = {
    buildId,
    gitSha,
    bunVersion,
    target,
    platform,
    architecture,
    file: basename(binary),
    fileSize: statSync(binary).size,
    sha256: sha256(binary),
    bundle,
    assetScan: {
      nativeAddonInputs: 0,
      wasmInputs: 0,
      piExecution: 'externalProduct',
      piRuntimeSources,
      forbiddenPiSdkPatterns,
      matchedForbiddenStrings,
    },
    bestEffort: platform === 'windows',
    signature,
    hostExecutionVerified,
  }
  writeFileSync(
    join(outputPath, `beecodeai-${platform}-${architecture}.audit.json`),
    `${JSON.stringify(audit, null, 2)}\n`,
  )

  if (platform === 'linux' && architecture === 'x64') {
    const runtimeEnv = { ...process.env }
    delete runtimeEnv.BEECODEAI_BUILD_ID
    delete runtimeEnv.BEECODEAI_BUILD_GIT_SHA
    delete runtimeEnv.BEECODEAI_BUILD_CLAUDE_AGENT_SDK_VERSION
    const version = execFileSync(binary, ['--version'], {
      encoding: 'utf8',
      env: runtimeEnv,
    }).trim()
    if (version !== buildId) throw new Error(`Compiled Daemon Build ID mismatch: ${version}`)
  }
}
