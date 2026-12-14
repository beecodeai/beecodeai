/**
 * 兼容性检测用到的子进程与隔离工具。
 *
 * 这些函数不承载业务判据（判据在 `lib.mjs`），只负责把命令跑起来、把隔离 HOME
 * 组织好。拆开是为了让 `run.mjs` 保持可读、不超行数硬线。
 */
import { spawn } from 'node:child_process'
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { basename, delimiter, join } from 'node:path'
import { l2JsonReportPath } from './lib.mjs'

/** 跑一条命令；不抛错，把退出码与输出交回调用方判定。 */
export function run(
  command,
  { cwd, env = process.env, timeoutMs = 15 * 60_000 } = {},
) {
  return new Promise((resolvePromise) => {
    const child = spawn('bash', ['-lc', command], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
    }, timeoutMs)
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => {
      clearTimeout(timer)
      resolvePromise({ code: 127, stdout, stderr: `${stderr}\n${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      resolvePromise({ code: code ?? 127, stdout, stderr })
    })
  })
}

export function tail(text, lines = 20) {
  return text.trimEnd().split('\n').slice(-lines).join('\n')
}

/** 去掉 ANSI 颜色：报告和任务评论里不需要终端转义序列。 */
export function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;]*m/g, '')
}

/**
 * 读 L2 的结构化报告：stdout 里只有 markdown 路径，JSON 在同目录。
 *
 * 读不到/不是 JSON 时返回 undefined，调用方按「没有报告」用退出码兜底；
 * 不能把 markdown 当 JSON 解析，也不能猜字段。
 */
export async function readL2Report(stdout) {
  const jsonPath = l2JsonReportPath(stdout)
  if (!jsonPath) return undefined
  try {
    return JSON.parse(await readFile(jsonPath, 'utf8'))
  } catch {
    return undefined
  }
}

/** 取子进程 CLI 最后一行 JSON：daemon 侧的日志前缀不会污染解析。 */
export function lastJson(stdout) {
  const line = stdout.trimEnd().split('\n').filter(Boolean).at(-1)
  if (!line) throw new Error('daemon 侧没有输出')
  return JSON.parse(line)
}

/**
 * 隔离环境：HOME 指到本次运行的临时目录，PATH 先放隔离 bin。
 *
 * 安装命令里的 `--prefix "$HOME/.local"` 会因此落到隔离目录；产品前缀不受影响。
 */
export function isolationEnv(home, base = process.env) {
  const bin = join(home, '.local', 'bin')
  const path = (base.PATH ?? '').split(delimiter).filter(Boolean)
  return {
    ...base,
    HOME: home,
    // Windows 的安装器读 USERPROFILE 而不是 HOME；不一起改就会写穿产品前缀。
    ...(base.USERPROFILE === undefined ? {} : { USERPROFILE: home }),
    PATH: [bin, ...path].join(delimiter),
    // 隔离 HOME 里的全局安装不归 mise 管，也不需要它的 shim：npm 是 mise 包装脚本时，
    // install 后会自动 reshim；隔离 HOME 让真实用户配置变成「非全局且未受信」，reshim
    // exit 1 会把装好的包装成安装失败。MISE_SKIP_RESHIM 是包装脚本自带的开关。
    MISE_SKIP_RESHIM: '1',
  }
}

/**
 * 隔离 HOME 的登录 shell rc。
 *
 * daemon 采集登录环境时会把 PATH 重置成系统目录（buildLoginSeed），再靠登录 shell 的
 * rc 取回用户 PATH。隔离 HOME 是空的，脚本类安装器放到 `~/.kimi-code/bin`、
 * `~/.mimocode/bin` 的引擎在 L2 里就会「未发现命令」。把本轮实际装到的 bin 目录写进
 * 登录 rc，登录环境才和真实用户一样看得到它们；bash 读 `.profile`，zsh 读 `.zprofile`。
 */
export async function writeLoginProfile(home, binDirs) {
  const line = `export PATH="${[...binDirs].join(':')}:$PATH"\n`
  await Promise.all([
    writeFile(join(home, '.profile'), line, 'utf8'),
    writeFile(join(home, '.zprofile'), line, 'utf8'),
  ])
}

/** 在隔离 HOME 里找装好的可执行文件：npm 类在 .local/bin，脚本类安装器在各自目录。 */
export async function resolveInstalledBinary(home, command) {
  const direct = join(home, '.local', 'bin', command)
  try {
    if ((await stat(direct)).isFile()) return direct
  } catch {
    // 继续按安装器自己的目录找（kimi → ~/.kimi-code/bin，mimo → ~/.mimocode/bin）。
  }
  const queue = [{ dir: home, depth: 0 }]
  while (queue.length > 0) {
    const { dir, depth } = queue.shift()
    if (depth > 4) continue
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.npm' || entry.name === '.cache') continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) queue.push({ dir: path, depth: depth + 1 })
      else if (entry.name === command && basename(dir) === 'bin') return path
    }
  }
  return undefined
}

/** 固定并发跑一组任务，结果按输入顺序返回。 */
export async function runPool(items, concurrency, worker) {
  const results = new Array(items.length)
  let cursor = 0
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      for (;;) {
        const index = cursor
        cursor += 1
        if (index >= items.length) return
        results[index] = await worker(items[index])
      }
    }),
  )
  return results
}
