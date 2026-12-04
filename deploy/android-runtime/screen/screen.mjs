#!/usr/bin/env node
// 虚拟屏幕的管理命令：取得/占用/释放/关闭，以及给包装器取当前 displayId。
//
// 屏幕由 App 主进程的 LocalControlServer 管，环境程序只看到本机回环的一个控制端口；
// controlToken 从 App 写的发现文件里读，不走命令行参数，避免进 shell 历史。
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_TIMEOUT_MS = 30 * 60_000
const COMMANDS = new Set(['acquire', 'release', 'close', 'display-id'])
const EXIT_USAGE = 1
const EXIT_BUSY = 2
const EXIT_UNSUPPORTED = 3
const EXIT_UNREACHABLE = 4
const EXIT_UNAUTHORIZED = 5
const EXIT_START_FAILED = 6
const EXIT_NOT_CONNECTED = 7
const EXIT_NOT_OPEN = 8
/** 每个命令接受的参数：不接受的直接报用法错误，避免 --timeout 之类的参数被静默忽略。 */
const COMMAND_FLAGS = {
	acquire: ['timeout', 'force'],
	release: [],
	close: [],
	'display-id': [],
}

const USAGE = `用法：
  screen acquire [--timeout 30m] [--force] [--json]
                              取得/占用虚拟屏；没有就建。默认占用 30 分钟，同会话再次
                              acquire 续期
  screen release [--json]     释放自己的占用，屏保留给下一个 Agent
  screen close   [--json]     关掉自己占用的屏（销毁）
  screen display-id [--json]  打印当前 displayId；没有虚拟屏时输出 null（包装器用）

holder 取自环境变量 BEECODEAI_SESSION_CONTEXT，拼成 agent-<agentId>/task-<taskId>；
控制端口和 controlToken 取自 ~/.beecodeai/local-control.json。

命令失败时按退出码处理：
  0 成功
  1 用法错误
  2 被别的会话占用：停手、告诉用户，确认对方不用了再 acquire --force
  3 系统不支持虚拟屏（需要 Android 13 及以上）：改用物理屏（vision --physical）
  4 控制端口不可达：先请用户在本机页启动本机服务
  5 controlToken 不匹配：检查 ~/.beecodeai/local-control.json
  6 创建/启动失败：稍后重试；App 会自动恢复
  7 设备控制未连接：先请用户在本机页开启设备控制
  8 没有虚拟屏（写操作）：先运行 screen acquire`

/** CLI 只输出事实和下一步；错误用退出码区分场景，脚本按退出码分支。 */
export class CliError extends Error {
	constructor(message, exitCode = EXIT_USAGE) {
		super(message)
		this.name = 'CliError'
		this.exitCode = exitCode
	}
}

export function parseDuration(text) {
	if (typeof text !== 'string' || !text.trim()) throw new CliError('--timeout 需要时长，例如 30m、30s、500ms')
	const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim())
	if (!match) throw new CliError(`无法识别时长「${text}」，用 500ms / 30s / 30m / 1h`)
	const value = Number.parseInt(match[1], 10)
	const unit = match[2] ?? 'ms'
	const factor = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000
	const ms = value * factor
	if (!Number.isSafeInteger(ms) || ms <= 0) throw new CliError('--timeout 必须是正数时长')
	return ms
}

/** 身份只取 agentId/taskId；解析不到就报用法错误，不猜。 */
export function holderFromContext(encoded) {
	if (typeof encoded !== 'string' || !encoded) {
		throw new CliError('没有 BEECODEAI_SESSION_CONTEXT，无法确定 holder：请在本机服务里运行', EXIT_USAGE)
	}
	let payload
	try {
		payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
	} catch {
		throw new CliError('BEECODEAI_SESSION_CONTEXT 不是有效的 base64url JSON', EXIT_USAGE)
	}
	const agentId = payload?.agentId
	const taskId = payload?.taskId
	if (!Number.isSafeInteger(agentId) || agentId <= 0 || !Number.isSafeInteger(taskId) || taskId <= 0) {
		throw new CliError('BEECODEAI_SESSION_CONTEXT 缺少 agentId/taskId', EXIT_USAGE)
	}
	return `agent-${agentId}/task-${taskId}`
}

/** 参数值不能缺、也不能把下一个选项当成值（--timeout --json 会静默把 --json 当值）。 */
function flagValue(argv, index, flag) {
	return nonEmptyFlagValue(argv[index], flag)
}

function nonEmptyFlagValue(value, flag) {
	if (typeof value !== 'string' || !value || value.startsWith('-')) throw new CliError(`${flag} 需要一个值`)
	return value
}

export function parseArgs(argv) {
	const args = { command: null, timeoutMs: DEFAULT_TIMEOUT_MS, force: false, json: false, help: false }
	const seen = new Set()
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]
		if (arg === '--help' || arg === '-h') {
			args.help = true
		} else if (arg === '--json') {
			args.json = true
		} else if (arg === '--force') {
			args.force = true
			seen.add('force')
		} else if (arg === '--timeout') {
			args.timeoutMs = parseDuration(flagValue(argv, ++index, '--timeout'))
			seen.add('timeout')
		} else if (arg.startsWith('--timeout=')) {
			args.timeoutMs = parseDuration(arg.slice('--timeout='.length))
			seen.add('timeout')
		} else if (arg.startsWith('-')) {
			throw new CliError(`未知参数：${arg}`)
		} else if (args.command === null) {
			args.command = arg
		} else {
			throw new CliError(`多余的参数：${arg}`)
		}
	}
	if (args.help) return args
	if (!args.command) throw new CliError('缺少命令：acquire / release / close / display-id')
	if (!COMMANDS.has(args.command)) throw new CliError(`未知命令：${args.command}`)
	const allowed = new Set(COMMAND_FLAGS[args.command])
	for (const name of ['timeout', 'force']) {
		if (seen.has(name) && !allowed.has(name)) throw new CliError(`--${name} 不能用于 ${args.command}`)
	}
	return args
}

export function discoveryPath(home = homedir()) {
	return join(home, '.beecodeai', 'local-control.json')
}

export function readDiscovery(file) {
	if (!existsSync(file)) {
		throw new CliError('本机服务没有运行：找不到 ' + file + '（先请用户在本机页启动本机服务）', EXIT_UNREACHABLE)
	}
	let parsed
	try {
		parsed = JSON.parse(readFileSync(file, 'utf8'))
	} catch (error) {
		throw new CliError('无法读取 ' + file + '：' + error.message, EXIT_UNREACHABLE)
	}
	const controlPort = parsed?.controlPort
	const controlToken = parsed?.controlToken
	if (!Number.isInteger(controlPort) || controlPort <= 0 || controlPort > 65535 || typeof controlToken !== 'string' || !controlToken) {
		throw new CliError(file + ' 内容不完整：需要 controlPort 和 controlToken', EXIT_UNREACHABLE)
	}
	return { controlPort, controlToken }
}

/** 控制面一条命令一个路径，名字和 CLI 命令一致；display-id 是 GET + query。 */
export function request(discovery, method, action, { body, query } = {}) {
	return new Promise((resolve, reject) => {
		const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), 'utf8')
		const search = query ? '?' + new URLSearchParams(query).toString() : ''
		const headers = { Authorization: `Bearer ${discovery.controlToken}` }
		if (payload) {
			headers['Content-Type'] = 'application/json'
			headers['Content-Length'] = payload.length
		}
		const req = http.request(
			{
				host: '127.0.0.1',
				port: discovery.controlPort,
				path: `/api/screen/${action}${search}`,
				method,
				headers,
				timeout: 30_000,
			},
			(response) => {
				const chunks = []
				response.on('data', (chunk) => chunks.push(chunk))
				response.on('end', () => {
					const text = Buffer.concat(chunks).toString('utf8')
					let parsed
					try {
						parsed = text ? JSON.parse(text) : {}
					} catch {
						reject(new CliError('控制面返回了无法解析的响应：' + text.slice(0, 200), EXIT_UNREACHABLE))
						return
					}
					resolve({ status: response.statusCode ?? 0, body: parsed })
				})
			},
		)
		req.on('timeout', () => {
			// 自己 settle，别让下面的 error 处理再包一层「无法连接…」把真正的原因盖掉。
			reject(new CliError(`控制面 30 秒没有响应（127.0.0.1:${discovery.controlPort}）`, EXIT_UNREACHABLE))
			req.destroy()
		})
		req.on('error', (error) => {
			reject(new CliError('无法连接本机控制面（127.0.0.1:' + discovery.controlPort + '）：' + error.message, EXIT_UNREACHABLE))
		})
		req.end(payload ?? undefined)
	})
}

function formatTime(ms) {
	const date = new Date(ms)
	const pad = (value) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function failFromResponse(status, body, discoveryFile, command) {
	const code = typeof body?.code === 'string' ? body.code : 'UnknownError'
	const message = typeof body?.message === 'string' && body.message ? body.message : `控制面返回 HTTP ${status}`
	if (code === 'ScreenBusy') {
		const holder = typeof body?.data?.holder === 'string' && body.data.holder ? body.data.holder : null
		const expiresAt = body?.data?.expiresAt
		const until = Number.isFinite(expiresAt) ? `（至 ${formatTime(expiresAt)}）` : ''
		const hint = command === 'acquire' ? '：确认对方不用了再加 acquire --force' : '：先停手并告诉用户'
		// 控制面错误体可能没有 data：这时用 message（App 的 message 里已经带了 holder 和剩余时间）。
		throw new CliError((holder ? `虚拟屏幕已被 ${holder} 占用${until}` : message) + hint, EXIT_BUSY)
	}
	if (code === 'ScreenUnsupported') throw new CliError(message + '：升级系统后再试', EXIT_UNSUPPORTED)
	if (code === 'DeviceNotConnected') throw new CliError(message + '：先请用户在本机页开启设备控制', EXIT_NOT_CONNECTED)
	if (code === 'ScreenNotOpen') throw new CliError(message + '：先运行 screen acquire', EXIT_NOT_OPEN)
	if (code === 'ScreenStartFailed') throw new CliError(message + '：稍后重试；App 会自动恢复', EXIT_START_FAILED)
	if (code === 'AuthenticationRequired') {
		throw new CliError(message + '：检查 ' + discoveryFile + ' 里的 controlToken', EXIT_UNAUTHORIZED)
	}
	throw new CliError(`${message}（${code}）`, EXIT_USAGE)
}

/** 默认输出面向人：acquire / display-id 只给 displayId；release / close 成功无输出。 */
export function renderText(command, result) {
	if (command === 'acquire' || command === 'display-id') return String(result?.displayId ?? null)
	return ''
}

export async function main(argv, env = process.env, io = process) {
	const args = parseArgs(argv)
	if (args.help) {
		io.stdout.write(USAGE + '\n')
		return 0
	}
	const discoveryFile = discoveryPath(env.HOME || homedir())
	const discovery = readDiscovery(discoveryFile)
	const holder = holderFromContext(env.BEECODEAI_SESSION_CONTEXT)
	let method = 'POST'
	let body
	let query
	if (args.command === 'acquire') {
		body = { holder, timeoutMs: args.timeoutMs, force: args.force }
	} else if (args.command === 'release' || args.command === 'close') {
		body = { holder }
	} else {
		method = 'GET'
		query = { holder }
	}
	const { status, body: responseBody } = await request(discovery, method, args.command, { body, query })
	if (status >= 400) failFromResponse(status, responseBody, discoveryFile, args.command)
	if (args.json) {
		io.stdout.write(JSON.stringify(responseBody) + '\n')
	} else {
		const text = renderText(args.command, responseBody)
		if (text) io.stdout.write(text + '\n')
	}
	return 0
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href
if (invokedDirectly) {
	main(process.argv.slice(2)).then(
		(code) => {
			process.exitCode = code
		},
		(error) => {
			const message = error instanceof CliError ? error.message : error?.message || String(error)
			process.stderr.write(message + '\n')
			process.exitCode = error instanceof CliError ? error.exitCode : EXIT_USAGE
		},
	)
}
