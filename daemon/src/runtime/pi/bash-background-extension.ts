import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { getBeecodeaiDir } from '../../env-config'

/**
 * pi bash 后台扩展：前台最多等 2 分钟，到点不杀、转后台继续跑；timeout 是命令
 * 总运行上限（默认 30 分钟、上限 2 小时），到点杀进程组并发会话内通知。
 *
 * 扩展源码以内嵌字符串保存（同 deepseekharness/app-plugin.ts），daemon 物化到
 * 数据根的 runtime/pi/bash-background 后用 --extension 加载。只替换 pi 公开的
 * operations 执行钩子：工具描述之外，参数、环境变量、输出累积/截断、渲染仍由
 * pi 负责（调用，不复制）。
 *
 * 加载失败（语法错误 / 模块解析失败）会让 pi 直接退出，因此物化产物由 daemon
 * 单测用真实 pi 加载一次来拦截；运行期不做校验或探针。
 */
export interface PiBashBackgroundConstants {
  /** 前台等待上限；到点转后台，不杀。 */
  foregroundWaitSeconds?: number
  /** timeout 省略时的总运行上限。 */
  defaultTimeoutSeconds?: number
  /** timeout 的夹取上限。 */
  maxTimeoutSeconds?: number
}

export const PI_BASH_BACKGROUND_DEFAULT_FOREGROUND_WAIT_SECONDS = 120
export const PI_BASH_BACKGROUND_DEFAULT_TIMEOUT_SECONDS = 1_800
export const PI_BASH_BACKGROUND_MAX_TIMEOUT_SECONDS = 7_200

/**
 * 扩展源码。三个阈值先写成占位符，由 renderPiBashBackgroundExtension 渲染：
 * 生产用默认值，单测/验证脚本用更短的阈值跑同一份源码。
 * 源码里的换行统一用 NL 常量构造，避免外层模板字面量转义。
 */
export const PI_BASH_BACKGROUND_EXTENSION_SOURCE = `
// BeeCodeAI pi bash background extension.
//
// Materialized by the daemon into <dataRoot>/runtime/pi/bash-background and
// loaded with --extension. It replaces only bash execution through pi's public
// operations hook; the tool description, parameters, environment, output
// accumulation/truncation and rendering stay in pi.

import * as piSdk from '@earendil-works/pi-coding-agent'
import { createWriteStream, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { constants as osConstants, homedir, tmpdir } from 'node:os'
import { spawn, spawnSync } from 'node:child_process'
import { isAbsolute, join } from 'node:path'
import { randomUUID } from 'node:crypto'

const NL = String.fromCharCode(10)
const FOREGROUND_WAIT_SECONDS = __FOREGROUND_SECONDS__
const DEFAULT_TIMEOUT_SECONDS = __DEFAULT_TIMEOUT_SECONDS__
const MAX_TIMEOUT_SECONDS = __MAX_TIMEOUT_SECONDS__

function formatDuration(seconds) {
  return seconds % 60 === 0 ? seconds / 60 + 'm' : seconds + 's'
}

/**
 * 安卓：Agent 的 shell 是随包运行时 bash；兼容层只在 spawn env 的 PREFIX 等于
 * BEE_TERMUX_USER_PREFIX 时才保留调用方的 PREFIX（beeExecNativePreservePrefix 的
 * keepPrefix 分支）。Pi 进程的 PREFIX 是核心前缀，不显式覆盖会让 Agent 里的 $PREFIX
 * 变成核心前缀，违背 README「Agent 命令环境里 PREFIX 是用户前缀」的契约。
 */
function withUserCommandPrefix(env) {
  const userPrefix = env?.BEE_TERMUX_USER_PREFIX
  if (!userPrefix) return env
  return { ...env, PREFIX: userPrefix }
}

/**
 * pi 内置 bash 工具用 settingsManager 归一化后的 shellPath；SDK 没导出 normalizePath，
 * 这里只处理能确定的绝对路径与 ~，拿不准时交回默认解析（与替换前的行为一致）。
 */
function normalizedShellPath(value) {
  if (typeof value !== 'string' || value === '') return undefined
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return join(homedir(), value.slice(2))
  return isAbsolute(value) ? value : undefined
}

export default function (pi) {
  try {
    const createBashToolDefinition = piSdk.createBashToolDefinition
    const getShellConfig = piSdk.getShellConfig
    if (
      typeof createBashToolDefinition !== 'function' ||
      typeof getShellConfig !== 'function'
    ) {
      console.error(
        '[pi-bash-background] pi API is missing createBashToolDefinition/getShellConfig; keeping the built-in bash tool',
      )
      return
    }
    const jobsRoot = join(process.env.PI_CODING_AGENT_SESSION_DIR || tmpdir(), 'bash-jobs')
    const jobs = new Set()
    let closing = false

    function killJob(job) {
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/T', '/F', '/PID', String(job.pid)], { stdio: 'ignore' })
        } else {
          process.kill(-job.pid, 'SIGTERM')
        }
      } catch {}
    }

    function notifyFinished(job) {
      if (closing) return
      let exit = 'unknown'
      try {
        exit = readFileSync(job.exitPath, 'utf8').trim() || 'unknown'
      } catch {}
      const killed = job.timedOut || (typeof job.exitCode === 'number' && job.exitCode >= 128)
      let status
      if (job.timedOut) {
        status =
          'Background bash job killed: reached the ' +
          formatDuration(job.totalSeconds) +
          ' limit.'
      } else if (killed) {
        status = 'Background bash job killed: exit ' + exit + '.'
      } else if (job.exitCode === 0) {
        status = 'Background bash job finished: exit 0.'
      } else {
        status = 'Background bash job exited: exit ' + exit + '.'
      }
      const command = job.command.length > 200 ? job.command.slice(0, 200) + '...' : job.command
      try {
        pi.sendMessage(
          {
            customType: 'pi-bash-background',
            content: status + NL + 'Command: ' + command + NL + 'Output: ' + job.logPath,
            display: false,
            // 结构化字段给 daemon 投影成会话里的系统消息，UI 不解析上面的文本。
            details: {
              kind: 'bash_background_finished',
              status: job.timedOut ? 'timed_out' : killed ? 'killed' : 'finished',
              ...(typeof job.exitCode === 'number' ? { exitCode: job.exitCode } : {}),
              command: job.command,
              outputPath: job.logPath,
            },
          },
          { triggerTurn: true, deliverAs: 'followUp' },
        )
      } catch {}
    }

    function createOperations(shellPath) {
      return {
        async exec(command, cwd, { onData, signal, timeout, env }) {
          // 与 pi 内置 bash 工具一致：每次执行时按 settings.shellPath 解析 shell。
          const shell = getShellConfig(shellPath)
          const requested =
            typeof timeout === 'number' && Number.isFinite(timeout)
              ? timeout
              : DEFAULT_TIMEOUT_SECONDS
          const totalSeconds = Math.min(Math.max(requested, 1), MAX_TIMEOUT_SECONDS)
          const foregroundSeconds = Math.min(FOREGROUND_WAIT_SECONDS, totalSeconds)
          const dir = join(jobsRoot, randomUUID())
          mkdirSync(dir, { recursive: true })
          const logPath = join(dir, 'output.log')
          const exitPath = logPath + '.exit'
          writeFileSync(logPath, '')
          writeFileSync(exitPath, '')
          writeFileSync(join(dir, 'command.sh'), command)
          const stdinMode = shell.commandTransport === 'stdin'
          const child = spawn(shell.shell, stdinMode ? shell.args : [...shell.args, command], {
            cwd,
            env: withUserCommandPrefix(env),
            detached: true,
            windowsHide: true,
            stdio: [stdinMode ? 'pipe' : 'ignore', 'pipe', 'pipe'],
          })
          if (stdinMode) child.stdin?.end(command)
          writeFileSync(logPath + '.pid', String(child.pid))
          const log = createWriteStream(logPath)
          const job = {
            dir,
            logPath,
            exitPath,
            pid: child.pid,
            command,
            promoted: false,
            timedOut: false,
            totalSeconds,
            exitCode: undefined,
            exited: false,
          }
          let promoted = false
          const onChunk = (data) => {
            log.write(data)
            if (!promoted) onData(data)
          }
          child.stdout.on('data', onChunk)
          child.stderr.on('data', onChunk)

          const finished = new Promise((resolve, reject) => {
            child.once('error', reject)
            child.once('exit', (code, sig) => {
              job.exited = true
              job.exitCode = job.timedOut
                ? 124
                : code === null
                  ? 128 + (osConstants.signals[sig] ?? 0)
                  : code
              writeFileSync(exitPath, String(job.exitCode))
              log.end()
              if (job.promoted) notifyFinished(job)
              resolve(job.exitCode)
            })
          })
          const abort = () => killJob(job)
          if (signal) {
            if (signal.aborted) abort()
            else signal.addEventListener('abort', abort, { once: true })
          }
          let foregroundTimer
          const deadline = new Promise((resolve) => {
            foregroundTimer = setTimeout(() => resolve('deadline'), foregroundSeconds * 1000)
          })
          let outcome
          try {
            outcome = await Promise.race([
              finished.then((code) => ({ kind: 'done', code })),
              deadline,
            ])
          } catch (error) {
            clearTimeout(foregroundTimer)
            rmSync(dir, { recursive: true, force: true })
            throw error
          }
          clearTimeout(foregroundTimer)
          if (outcome.kind !== 'done' && job.exited) {
            outcome = { kind: 'done', code: await finished }
          }
          if (outcome.kind === 'done') {
            signal?.removeEventListener('abort', abort)
            jobs.delete(job)
            await new Promise((resolve) => log.end(resolve))
            rmSync(dir, { recursive: true, force: true })
            if (signal?.aborted) throw new Error('aborted')
            return { exitCode: outcome.code }
          }
          // timeout 就是总时限：到点仍在跑就直接杀，pi 渲染「Command timed out after N seconds」。
          if (totalSeconds <= foregroundSeconds) {
            killJob(job)
            await finished.catch(() => {})
            rmSync(dir, { recursive: true, force: true })
            throw new Error('timeout:' + totalSeconds)
          }
          promoted = true
          job.promoted = true
          writeFileSync(logPath + '.promoted', String(child.pid))
          const stopCommand =
            process.platform === 'win32'
              ? 'taskkill /T /F /PID ' + child.pid
              : 'kill -TERM -' + child.pid
          onData(
            Buffer.from(
              NL +
                '[not finished] Moved to background after ' +
                foregroundSeconds +
                's; exit code will be available when it ends.' +
                NL +
                'Output: ' +
                logPath +
                NL +
                'Exit code: ' +
                exitPath +
                ' (written when it ends; killed at ' +
                totalSeconds +
                's)' +
                NL +
                'Stop: ' +
                stopCommand +
                NL +
                'A notification will be posted when it ends.' +
                NL,
            ),
          )
          jobs.add(job)
          signal?.removeEventListener('abort', abort)
          child.unref()
          const totalTimer = setTimeout(() => {
            job.timedOut = true
            killJob(job)
          }, Math.max(totalSeconds - foregroundSeconds, 0) * 1000)
          totalTimer.unref?.()
          // 转后台时命令还在跑，没有最终退出码：-1 是哨兵（真实退出状态是 0–255），
          // 让 codemode 等结构化消费者不再把"还在跑"当成"已成功完成"。
          return { exitCode: -1 }
        },
      }
    }

    pi.on('session_start', () => {
      if (!pi.getActiveTools().includes('bash')) return
      // 替换 pi 内置 bash 工具时必须把它从 settings 读到的 shellPath / shellCommandPrefix
      // 原样带过去；只传 operations 会让 pi 回退 getShellConfig() 默认解析。
      const settings = pi.getSettings()
      const shellPath = normalizedShellPath(settings.shellPath)
      const definition = createBashToolDefinition(process.cwd(), {
        operations: createOperations(shellPath),
        ...(shellPath ? { shellPath } : {}),
        ...(settings.shellCommandPrefix ? { commandPrefix: settings.shellCommandPrefix } : {}),
      })
      definition.description =
        definition.description + ' Long-running commands continue in the background.'
      definition.parameters.properties.timeout.description =
        'Total runtime limit in seconds (default ' +
        DEFAULT_TIMEOUT_SECONDS +
        ', max ' +
        MAX_TIMEOUT_SECONDS +
        '); a command still running after 2 minutes continues in the background and is killed at the limit.'
      pi.registerTool(definition)
    })

    // promoted 结果只改了退出码哨兵（-1），pi 会据此追加 "Command exited with code -1"
    // 并把结果标成错误。这里把"还在跑"改回非错误呈现：剥掉 pi 追加的那行、置 isError false，
    // 结构化结果原样带回给 codemode，另用 details.bashStatus 给 UI 一个中性状态。
    // 判据必须用结构化字段：这个钩子对所有工具生效，按文本匹配会把 read/grep 到这段源码的
    // 结果也误判成后台运行（-1 只可能来自上面的 promoted 分支；真实退出码是 0–255、超时 124）。
    pi.on('tool_result', (event) => {
      if (event.toolName !== 'bash' || event.structuredContent?.exit_code !== -1) return undefined
      const blocks = Array.isArray(event.content) ? event.content : []
      const text = blocks.map((block) => block.text || '').join('')
      // pi 会在正文末尾追加 "Command exited with code -1"（前面可能带空行），只去掉这一行。
      const lines = text.split(NL)
      while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
      if (lines.length > 0 && lines[lines.length - 1].trim() === 'Command exited with code -1') {
        lines.pop()
        while (lines.length > 0 && lines[lines.length - 1].trim() === '') lines.pop()
      }
      return {
        isError: false,
        content: [{ type: 'text', text: lines.join(NL) }],
        structuredContent: event.structuredContent,
        details: { ...(event.details || {}), bashStatus: 'running' },
      }
    })

    pi.on('session_shutdown', () => {
      closing = true
      for (const job of jobs) killJob(job)
      jobs.clear()
    })
  } catch (error) {
    console.error(
      '[pi-bash-background] registration failed; keeping the built-in bash tool: ' + String(error),
    )
  }
}
`

export function renderPiBashBackgroundExtension(options: PiBashBackgroundConstants = {}): string {
  const foreground = readSeconds(
    options.foregroundWaitSeconds,
    PI_BASH_BACKGROUND_DEFAULT_FOREGROUND_WAIT_SECONDS,
    'foregroundWaitSeconds',
  )
  const total = readSeconds(
    options.defaultTimeoutSeconds,
    PI_BASH_BACKGROUND_DEFAULT_TIMEOUT_SECONDS,
    'defaultTimeoutSeconds',
  )
  const max = readSeconds(
    options.maxTimeoutSeconds,
    PI_BASH_BACKGROUND_MAX_TIMEOUT_SECONDS,
    'maxTimeoutSeconds',
  )
  if (foreground > total || total > max) {
    throw new Error('bash background constants must satisfy foreground <= default <= max')
  }
  return PI_BASH_BACKGROUND_EXTENSION_SOURCE.replace('__FOREGROUND_SECONDS__', String(foreground))
    .replace('__DEFAULT_TIMEOUT_SECONDS__', String(total))
    .replace('__MAX_TIMEOUT_SECONDS__', String(max))
}

function readSeconds(value: number | undefined, fallback: number, name: string): number {
  const resolved = value ?? fallback
  if (!Number.isSafeInteger(resolved) || resolved <= 0) {
    throw new Error(name + ' must be a positive integer')
  }
  return resolved
}

/** 原子写入扩展文件；失败返回 undefined，会话继续用内置 bash。 */
export function materializePiBashBackgroundExtension(
  options: PiBashBackgroundConstants = {},
): string | undefined {
  const directory = join(getBeecodeaiDir(), 'runtime', 'pi', 'bash-background')
  const extensionPath = join(directory, 'pi-bash-background.mjs')
  const temporary = join(
    directory,
    'pi-bash-background.' + process.pid + '.' + randomUUID() + '.mjs',
  )
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    writeFileSync(temporary, renderPiBashBackgroundExtension(options), {
      encoding: 'utf8',
      mode: 0o600,
    })
    renameSync(temporary, extensionPath)
    return extensionPath
  } catch (error) {
    try {
      rmSync(temporary, { force: true })
    } catch {
      // best effort
    }
    const message = error instanceof Error ? error.message : String(error)
    console.warn('[pi] cannot materialize the bash background extension: ' + message)
    return undefined
  }
}
