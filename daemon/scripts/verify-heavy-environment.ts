import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { arch } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { taskSessionWrappersDir } from '../src/services/task-paths'
import { parseSessionContext, SESSION_CONTEXT_ENV } from '../src/session-context'

const execFileAsync = promisify(execFile)
const repositoryTmp = resolve(process.cwd(), 'tmp')
const platformBinary = arch() === 'arm64' ? 'beecodeai-linux-arm64' : 'beecodeai-linux-x64'
const binary = resolve(
  process.env.BEECODEAI_HEAVY_VERIFY_BINARY ?? join('dist', 'production', platformBinary),
)
const contextValue = process.env[SESSION_CONTEXT_ENV]
if (!contextValue) throw new Error(`${SESSION_CONTEXT_ENV} is required`)
const context = parseSessionContext(contextValue)
const wrappersDir = taskSessionWrappersDir(context.taskId, context.sessionId)

interface CommandResult {
  stdout: string
  stderr: string
}

async function run(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; allowFailure?: boolean } = {},
): Promise<CommandResult> {
  try {
    return await execFileAsync(binary, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      encoding: 'utf8',
      timeout: 35_000,
      maxBuffer: 4 * 1024 * 1024,
    })
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string }
    if (options.allowFailure) {
      return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? failure.message }
    }
    throw error
  }
}

async function waitForFile(path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await access(path)
      return
    } catch {
      await new Promise((resolveTurn) => setTimeout(resolveTurn, 25))
    }
  }
  throw new Error(`timed out waiting for ${path}`)
}

async function waitForProcessExit(pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      await access(`/proc/${pid}`)
      await new Promise((resolveTurn) => setTimeout(resolveTurn, 25))
    } catch {
      return
    }
  }
  throw new Error(`process ${pid} did not exit`)
}

async function writeExecutable(path: string, body: string): Promise<void> {
  await writeFile(path, `#!/bin/bash\nset -euo pipefail\n${body}\n`, { mode: 0o755 })
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function stopIgnoringMissing(name: string, env: NodeJS.ProcessEnv): Promise<void> {
  await run(['--json', 'heavy', 'stop', name], { env, allowFailure: true })
}

async function main(): Promise<void> {
  if (process.platform !== 'linux') throw new Error('Heavy acceptance requires Linux')
  await access(binary, constants.X_OK)
  await mkdir(repositoryTmp, { recursive: true })
  const root = join(repositoryTmp, `heavy-acceptance-${process.pid}`)
  const probeBin = join(root, 'profile-bin')
  const cwdOne = join(root, 'cwd-one')
  const cwdTwo = join(root, 'cwd-two')
  // root 本身也要建：只 mkdir 三个子目录会 ENOENT（父目录不存在）。
  await mkdir(root, { recursive: true })
  await Promise.all([mkdir(probeBin, { recursive: true }), mkdir(cwdOne), mkdir(cwdTwo)])

  const probe = join(probeBin, 'profile-heavy-probe')
  const probeBody = [
    'pwd > "$OUTPUT.pwd"',
    '/usr/bin/printf "%s\\0" "$@" > "$OUTPUT.argv"',
    '{',
    '  printf "PATH=%s\\n" "$PATH"',
    '  printf "HOME=%s\\n" "$' + '{HOME-}"',
    '  printf "LANG=%s\\n" "$' + '{LANG-}"',
    '  printf "CUSTOM_VALUE=%s\\n" "$' + '{CUSTOM_VALUE-}"',
    '  printf "PROVIDER_TOKEN=%s\\n" "$' + '{PROVIDER_TOKEN-}"',
    '  printf "SESSION_CONTEXT_PRESENT=%s\\n" "$' + '{BEECODEAI_SESSION_CONTEXT+x}"',
    '} > "$OUTPUT.env"',
    '/bin/sleep 0.2',
  ].join('\n')
  await writeExecutable(probe, probeBody)
  await writeExecutable(join(cwdOne, 'relative-heavy-probe'), probeBody)
  await writeExecutable(
    join(cwdOne, 'long-heavy-probe'),
    '/bin/sleep 600 &\nchild=$!\nprintf "%s %s\\n" "$$" "$child" > "$OUTPUT.pids"\nwait "$child"',
  )

  const basePath = (process.env.PATH ?? '/usr/bin:/bin')
    .split(delimiter)
    .filter((entry) => entry !== wrappersDir)
    .join(delimiter)
  const callerPath = [probeBin, wrappersDir, process.env.PATH ?? '/usr/bin:/bin'].join(delimiter)
  const expectedPath = [probeBin, basePath].join(delimiter)
  const callerEnv = {
    ...process.env,
    PATH: callerPath,
    CUSTOM_VALUE: 'caller-custom',
    PROVIDER_TOKEN: 'caller-provider',
  }
  const prefix = `h539${process.pid}`.toLowerCase()
  const names = [`${prefix}a`, `${prefix}b`, `${prefix}r`, `${prefix}s`]

  try {
    const expectedArgs = ['', 'Unicode-中文', 'quote"single', 'back\\slash']
    for (const [index, cwd] of [cwdOne, cwdTwo].entries()) {
      const output = join(root, `probe-${index}`)
      const name = names[index]!
      await run(['--json', 'heavy', name, '--', 'profile-heavy-probe', ...expectedArgs], {
        cwd,
        env: { ...callerEnv, OUTPUT: output },
      })
      await waitForFile(`${output}.env`)
      assertEqual((await readFile(`${output}.pwd`, 'utf8')).trim(), cwd, `cwd ${index}`)
      const argv = (await readFile(`${output}.argv`)).toString('utf8').split('\0').slice(0, -1)
      assertEqual(JSON.stringify(argv), JSON.stringify(expectedArgs), `argv ${index}`)
      const environment = await readFile(`${output}.env`, 'utf8')
      if (environment.includes(wrappersDir))
        throw new Error('Session wrapper remained in Heavy PATH')
      if (!environment.includes(`PATH=${expectedPath}\n`)) {
        throw new Error(`Heavy PATH did not preserve caller order: ${environment}`)
      }
      for (const expected of [
        `HOME=${process.env.HOME ?? ''}`,
        `LANG=${process.env.LANG ?? ''}`,
        'CUSTOM_VALUE=caller-custom',
        'PROVIDER_TOKEN=caller-provider',
        'SESSION_CONTEXT_PRESENT=',
      ]) {
        if (!environment.includes(`${expected}\n`)) throw new Error(`missing ${expected}`)
      }
    }

    const relativeOutput = join(root, 'relative')
    await run(['--json', 'heavy', names[2]!, '--', './relative-heavy-probe', 'relative'], {
      cwd: cwdOne,
      env: { ...callerEnv, OUTPUT: relativeOutput },
    })
    await waitForFile(`${relativeOutput}.pwd`)
    assertEqual((await readFile(`${relativeOutput}.pwd`, 'utf8')).trim(), cwdOne, 'relative cwd')

    const daemonPathFailure = await run(['--json', 'heavy', `${prefix}d`, '--', 'bash'], {
      cwd: cwdOne,
      env: { ...callerEnv, PATH: probeBin },
      allowFailure: true,
    })
    if (!daemonPathFailure.stderr.includes('exec 目标不可执行')) {
      throw new Error(`Daemon PATH rejection was not exposed: ${daemonPathFailure.stderr}`)
    }

    const longOutput = join(root, 'long')
    await run(['--json', 'heavy', names[3]!, '--', './long-heavy-probe'], {
      cwd: cwdOne,
      env: { ...callerEnv, OUTPUT: longOutput },
    })
    await waitForFile(`${longOutput}.pids`)
    const [leader, child] = (await readFile(`${longOutput}.pids`, 'utf8'))
      .trim()
      .split(/\s+/)
      .map(Number)
    if (!leader || !child) throw new Error('long probe did not report leader and child PIDs')
    await run(['--json', 'heavy', 'stop', names[3]!], { env: callerEnv })
    await Promise.all([waitForProcessExit(leader), waitForProcessExit(child)])
    const listed = JSON.parse(
      (await run(['--json', 'heavy', 'ls'], { env: callerEnv })).stdout,
    ) as {
      workloads: Array<{ name: string }>
    }
    if (listed.workloads.some((workload) => workload.name === names[3])) {
      throw new Error(`Heavy claim remained after stop: ${names[3]}`)
    }

    const version = (await run(['--version'])).stdout.trim()
    const status = JSON.parse((await run(['--json', 'daemon', 'status'])).stdout) as {
      active?: boolean
      buildId?: string
    }
    if (!status.active || !status.buildId)
      throw new Error('installed Daemon is not active or built')
    assertEqual(status.buildId, version, 'CLI/Daemon build ID')
    const hash = createHash('sha256')
      .update(await readFile(binary))
      .digest('hex')
    const report = {
      ok: true,
      buildId: version,
      binary,
      sha256: hash,
      cwd: [cwdOne, cwdTwo],
      wrapperRemoved: wrappersDir,
      processTreeStopped: [leader, child],
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await Promise.all(names.map((name) => stopIgnoringMissing(name, callerEnv)))
    await stopIgnoringMissing(`${prefix}d`, callerEnv)
    await rm(root, { recursive: true, force: true })
  }
}

await main()
