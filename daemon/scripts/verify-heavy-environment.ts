import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { access, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { arch, homedir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { taskSessionWrappersDir } from '../src/services/task-paths'
import { parseSessionContext, SESSION_CONTEXT_ENV } from '../src/session-context'

/**
 * Heavy 执行环境验收：验证 `beecodeai heavy` 的 cwd/argv/env 透传、session wrapper 隔离、
 * exec 拒绝可见性、stop 回收整棵进程树，以及 CLI 与实际安装的 daemon buildId 一致。
 *
 * 为什么在 VM 里跑：它要求「装好并在运行的部署」（工作区二进制会被 daemon status 拒绝），
 * 而 CI runner 上跑会碰到本机正在用的部署。VM 验收脚本 install 完 daemon 后，用
 * `--ssh ubuntu@<vm-ip>` 驱动本脚本，断言与本地运行完全同一份。
 *
 * 用法：
 *   # 本机（已有部署 + 当前 session context）
 *   bun scripts/verify-heavy-environment.ts
 *   # VM（VM 内已 daemon install；context 由 --session-context 传入）
 *   bun scripts/verify-heavy-environment.ts --ssh ubuntu@192.168.122.10 \
 *     --binary /home/ubuntu/.beecodeai-<代号>/bin/beecodeai --session-context <base64url>
 */

const execFileAsync = promisify(execFile)

interface CommandResult {
  stdout: string
  stderr: string
}

interface CommandOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  allowFailure?: boolean
}

/** 执行与文件读写的最小抽象：本地直接跑，VM 走 ssh，断言只写一遍。 */
interface Host {
  run(args: string[], options?: CommandOptions): Promise<CommandResult>
  readFile(path: string): Promise<string>
  writeFile(path: string, content: string): Promise<void>
  exists(path: string): Promise<boolean>
  mkdir(path: string): Promise<void>
  rm(path: string): Promise<void>
  tmpRoot(): string
  binarySha256(binary: string): Promise<string>
  home: string
  lang: string
  basePath: string
}

function parseArgs(argv: string[]) {
  const options: { ssh?: string; binary?: string; sessionContext?: string } = {}
  for (let index = 0; index < argv.length; index += 1) {
    const name = argv[index]
    const value = argv[index + 1]
    if (value === undefined) throw new Error(`missing value for ${name}`)
    index += 1
    if (name === '--ssh') options.ssh = value
    else if (name === '--binary') options.binary = value
    else if (name === '--session-context') options.sessionContext = value
    else throw new Error(`unknown argument ${name}`)
  }
  return options
}

const options = parseArgs(process.argv.slice(2))
const contextValue = options.sessionContext ?? process.env[SESSION_CONTEXT_ENV]
if (!contextValue) throw new Error(`${SESSION_CONTEXT_ENV} is required`)
const context = parseSessionContext(contextValue)
// 远端模式下，wrapper 目录属于 daemon 自己的数据根（--binary 所在部署），不是本机数据根；
// 否则会拿本机路径去比 VM 的环境，断言必然错。
const remoteDataRoot =
  options.ssh && options.binary ? resolve(dirname(resolve(options.binary)), '..') : undefined
const previousDataRoot = process.env.BEECODEAI_DIR
if (remoteDataRoot !== undefined) process.env.BEECODEAI_DIR = remoteDataRoot
const wrappersDir = taskSessionWrappersDir(context.taskId, context.sessionId)
if (remoteDataRoot !== undefined) {
  if (previousDataRoot === undefined) delete process.env.BEECODEAI_DIR
  else process.env.BEECODEAI_DIR = previousDataRoot
}

const platformBinary = arch() === 'arm64' ? 'beecodeai-linux-arm64' : 'beecodeai-linux-x64'

const SSH_OPTS = ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no', '-o', 'ConnectTimeout=8']

function ssh(target: string, args: string[], input?: string): string {
  return execFileSync('ssh', [...SSH_OPTS, target, ...args], {
    encoding: 'utf8',
    ...(input === undefined ? {} : { input }),
    maxBuffer: 8 * 1024 * 1024,
  })
}

function localHost(binary: string): Host {
  return {
    async run(args, runOptions = {}) {
      try {
        return await execFileAsync(binary, args, {
          cwd: runOptions.cwd,
          // 只传本轮覆写的键，其余继承本机环境（本地运行时等价于 process.env）。
          env: runOptions.env === undefined ? process.env : { ...process.env, ...runOptions.env },
          encoding: 'utf8',
          timeout: 35_000,
          maxBuffer: 4 * 1024 * 1024,
        })
      } catch (error) {
        const failure = error as Error & { stdout?: string; stderr?: string }
        if (runOptions.allowFailure) {
          return { stdout: failure.stdout ?? '', stderr: failure.stderr ?? failure.message }
        }
        throw error
      }
    },
    async readFile(path) {
      return readFile(path, 'utf8')
    },
    async writeFile(path, content) {
      await writeFile(path, content, { mode: 0o755 })
    },
    async exists(path) {
      try {
        await access(path, constants.F_OK)
        return true
      } catch {
        return false
      }
    },
    async mkdir(path) {
      await mkdir(path, { recursive: true })
    },
    async rm(path) {
      await rm(path, { recursive: true, force: true })
    },
    tmpRoot() {
      return resolve(process.cwd(), 'tmp')
    },
    async binarySha256(path) {
      return createHash('sha256')
        .update(await readFile(path))
        .digest('hex')
    },
    home: process.env.HOME ?? homedir(),
    lang: process.env.LANG ?? '',
    basePath: process.env.PATH ?? '/usr/bin:/bin',
  }
}

function remoteHost(target: string, binary: string): Host {
  // 单引号转义：env/argv 里可能出现 $、反引号、中文和引号，不能让 shell 展开。
  const quote = (value: string) => `'${value.replace(/'/gu, `'\\''`)}'`
  const envString = (env: NodeJS.ProcessEnv) =>
    Object.entries(env)
      .filter((entry): entry is [string, string] => entry[1] !== undefined)
      .map(([key, value]) => `${key}=${quote(value)}`)
      .join(' ')
  // 用非 login shell 探测，和运行时执行环境一致（login shell 会改 PATH）。
  // ssh 会把参数用空格拼起来再交给远端 shell，所以整条命令必须先 quote 成一个参数；
  // 再用 --noprofile/--norc 执行，避免 vm 的 shell rc 改写 PATH/环境而干扰断言。
  const probe = ssh(target, [
    'bash',
    '--noprofile',
    '--norc',
    '-c',
    quote('echo "$HOME"; echo "$' + '{LANG-}"; echo "$PATH"'),
  ])
  const [home, lang, basePath] = probe.trimEnd().split('\n')
  return {
    async run(args, runOptions = {}) {
      const command = []
      if (runOptions.cwd !== undefined) command.push(`cd ${quote(runOptions.cwd)} &&`)
      if (runOptions.env !== undefined) command.push(`env ${envString(runOptions.env)}`)
      command.push(quote(binary), ...args.map((arg) => quote(arg)))
      try {
        return {
          stdout: ssh(target, ['bash', '--noprofile', '--norc', '-c', quote(command.join(' '))]),
          stderr: '',
        }
      } catch (error) {
        const failure = error as Error & { stdout?: string; stderr?: string }
        const stderr = failure.stderr ?? failure.message
        if (runOptions.allowFailure) return { stdout: failure.stdout ?? '', stderr }
        throw new Error(stderr || failure.message)
      }
    },
    async readFile(path) {
      return ssh(target, ['cat', path])
    },
    async writeFile(path, content) {
      ssh(
        target,
        [
          'bash',
          '--noprofile',
          '--norc',
          '-c',
          quote(`cat > ${quote(path)} && chmod 755 ${quote(path)}`),
        ],
        content,
      )
    },
    async exists(path) {
      try {
        ssh(target, ['test', '-e', path])
        return true
      } catch {
        return false
      }
    },
    async mkdir(path) {
      ssh(target, ['mkdir', '-p', path])
    },
    async rm(path) {
      ssh(target, ['rm', '-rf', path])
    },
    tmpRoot() {
      return '/tmp'
    },
    async binarySha256(path) {
      return ssh(target, ['sha256sum', path]).trim().split(/\s+/u)[0]!
    },
    home,
    lang: lang ?? '',
    basePath: basePath ?? '/usr/bin:/bin',
  }
}

const binary = options.ssh
  ? (options.binary ??
    `/home/ubuntu/.beecodeai-${process.env.BEECODEAI_HEAVY_VERIFY_DEPLOYMENT ?? 'hu'}/bin/beecodeai`)
  : resolve(process.env.BEECODEAI_HEAVY_VERIFY_BINARY ?? join('dist', 'production', platformBinary))
const host = options.ssh ? remoteHost(options.ssh, binary) : localHost(binary)

async function main(): Promise<void> {
  const root = join(host.tmpRoot(), `heavy-acceptance-${process.pid}`)
  await host.mkdir(root)
  const probeBin = join(root, 'profile-bin')
  const cwdOne = join(root, 'cwd-one')
  const cwdTwo = join(root, 'cwd-two')
  await host.mkdir(probeBin)
  await host.mkdir(cwdOne)
  await host.mkdir(cwdTwo)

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
  const probePath = join(probeBin, 'profile-heavy-probe')
  await host.writeFile(probePath, `#!/bin/bash\nset -euo pipefail\n${probeBody}\n`)
  await host.writeFile(
    join(cwdOne, 'relative-heavy-probe'),
    `#!/bin/bash\nset -euo pipefail\n${probeBody}\n`,
  )
  await host.writeFile(
    join(cwdOne, 'long-heavy-probe'),
    '#!/bin/bash\nset -euo pipefail\n/bin/sleep 600 &\nchild=$!\nprintf "%s %s\\n" "$$" "$child" > "$OUTPUT.pids"\nwait "$child"\n',
  )

  const basePath = host.basePath
    .split(delimiter)
    .filter((entry) => entry !== wrappersDir)
    .join(delimiter)
  const callerPath = [probeBin, wrappersDir, host.basePath].join(delimiter)
  const expectedPath = [probeBin, basePath].join(delimiter)
  const callerEnv = {
    [SESSION_CONTEXT_ENV]: contextValue,
    PATH: callerPath,
    CUSTOM_VALUE: 'caller-custom',
    PROVIDER_TOKEN: 'caller-provider',
  }
  const prefix = `h539${process.pid}`.toLowerCase()
  const names = [`${prefix}a`, `${prefix}b`, `${prefix}r`, `${prefix}s`]

  const stopIgnoringMissing = async (name: string) => {
    await host.run(['--json', 'heavy', 'stop', name], { env: callerEnv, allowFailure: true })
  }

  try {
    const expectedArgs = ['', 'Unicode-中文', 'quote"single', 'back\\slash']
    for (const [index, cwd] of [cwdOne, cwdTwo].entries()) {
      const output = join(root, `probe-${index}`)
      await host.run(
        ['--json', 'heavy', names[index]!, '--', 'profile-heavy-probe', ...expectedArgs],
        {
          cwd,
          env: { ...callerEnv, OUTPUT: output },
        },
      )
      await waitForFile(host, `${output}.env`)
      assertEqual((await host.readFile(`${output}.pwd`)).trim(), cwd, `cwd ${index}`)
      const argv = (await host.readFile(`${output}.argv`)).split('\0').slice(0, -1)
      assertEqual(JSON.stringify(argv), JSON.stringify(expectedArgs), `argv ${index}`)
      const environment = await host.readFile(`${output}.env`)
      if (environment.includes(wrappersDir))
        throw new Error('Session wrapper remained in Heavy PATH')
      if (!environment.includes(`PATH=${expectedPath}\n`)) {
        throw new Error(`Heavy PATH did not preserve caller order: ${environment}`)
      }
      for (const expected of [
        `HOME=${host.home}`,
        `LANG=${host.lang}`,
        'CUSTOM_VALUE=caller-custom',
        'PROVIDER_TOKEN=caller-provider',
        'SESSION_CONTEXT_PRESENT=',
      ]) {
        if (!environment.includes(`${expected}\n`)) throw new Error(`missing ${expected}`)
      }
    }

    const relativeOutput = join(root, 'relative')
    await host.run(['--json', 'heavy', names[2]!, '--', './relative-heavy-probe', 'relative'], {
      cwd: cwdOne,
      env: { ...callerEnv, OUTPUT: relativeOutput },
    })
    await waitForFile(host, `${relativeOutput}.pwd`)
    assertEqual((await host.readFile(`${relativeOutput}.pwd`)).trim(), cwdOne, 'relative cwd')

    const daemonPathFailure = await host.run(['--json', 'heavy', `${prefix}d`, '--', 'bash'], {
      cwd: cwdOne,
      env: { ...callerEnv, PATH: probeBin },
      allowFailure: true,
    })
    if (!daemonPathFailure.stderr.includes('exec 目标不可执行')) {
      throw new Error(`Daemon PATH rejection was not exposed: ${daemonPathFailure.stderr}`)
    }

    const longOutput = join(root, 'long')
    await host.run(['--json', 'heavy', names[3]!, '--', './long-heavy-probe'], {
      cwd: cwdOne,
      env: { ...callerEnv, OUTPUT: longOutput },
    })
    await waitForFile(host, `${longOutput}.pids`)
    const [leader, child] = (await host.readFile(`${longOutput}.pids`))
      .trim()
      .split(/\s+/u)
      .map(Number)
    if (!leader || !child) throw new Error('long probe did not report leader and child PIDs')
    await host.run(['--json', 'heavy', 'stop', names[3]!], { env: callerEnv })
    await Promise.all([waitForProcessExit(host, leader), waitForProcessExit(host, child)])
    const listed = JSON.parse(
      (await host.run(['--json', 'heavy', 'ls'], { env: callerEnv })).stdout,
    ) as {
      items: Array<{ name: string }>
    }
    if (listed.items.some((workload) => workload.name === names[3])) {
      throw new Error(`Heavy claim remained after stop: ${names[3]}`)
    }

    const version = (await host.run(['--version'])).stdout.trim()
    const status = JSON.parse((await host.run(['--json', 'daemon', 'status'])).stdout) as {
      active?: boolean
      buildId?: string
    }
    if (!status.active || !status.buildId)
      throw new Error('installed Daemon is not active or built')
    assertEqual(status.buildId, version, 'CLI/Daemon build ID')
    const hash = await host.binarySha256(binary)
    console.log(
      JSON.stringify(
        {
          ok: true,
          buildId: version,
          binary,
          sha256: hash,
          cwd: [cwdOne, cwdTwo],
          wrapperRemoved: wrappersDir,
          processTreeStopped: [leader, child],
        },
        null,
        2,
      ),
    )
  } finally {
    await Promise.all(names.map((name) => stopIgnoringMissing(name)))
    await stopIgnoringMissing(`${prefix}d`)
    await host.rm(root)
  }
}

function assertEqual(actual: unknown, expected: unknown, label: string): void {
  if (actual !== expected) {
    throw new Error(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

async function waitForFile(host: Host, path: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await host.exists(path)) return
    await new Promise((resolveTurn) => setTimeout(resolveTurn, 25))
  }
  throw new Error(`timed out waiting for ${path}`)
}

async function waitForProcessExit(host: Host, pid: number, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!(await host.exists(`/proc/${pid}`))) return
    await new Promise((resolveTurn) => setTimeout(resolveTurn, 25))
  }
  throw new Error(`process ${pid} did not exit`)
}

if (process.platform !== 'linux') throw new Error('Heavy acceptance requires Linux')
await main()
