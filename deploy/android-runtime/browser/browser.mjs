#!/usr/bin/env node
// 隐藏浏览器的管理命令：启动/占用/释放/关闭，并把 CDP 地址交给 App 环境里的程序。
//
// 它只做管理动作，不做页面操作（open/click/screenshot 由调用方用标准 CDP 自己完成）。
// 控制面 token（controlToken）从 App 写的发现文件里读，不走命令行参数，避免进 shell 历史。
import { existsSync, readFileSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_TIMEOUT_MS = 5 * 60_000
const COMMANDS = new Set(['start', 'acquire', 'release', 'close'])
const EXIT_USAGE = 1
const EXIT_BUSY = 2
const EXIT_UNSUPPORTED = 3
const EXIT_UNREACHABLE = 4
const EXIT_UNAUTHORIZED = 5
const EXIT_UNAVAILABLE = 6
/** 每个命令接受的参数：不接受的直接报用法错误，避免 --timeout 之类的参数被静默忽略。 */
const COMMAND_FLAGS = {
	start: ['width', 'height'],
	acquire: ['timeout', 'holder', 'force', 'width', 'height'],
	release: ['holder', 'close'],
	close: [],
}

const USAGE = `用法：
  browser start   [--width <css>] [--height <css>] [--json]
                                                       启动浏览器实例，输出 CDP 地址
  browser acquire [--timeout 5m] [--force] [--holder <holder>]
                  [--width <css>] [--height <css>] [--json]
                                                       占用实例；被占用时报告当前 holder
  browser release [--holder <holder>] [--close] [--json]
                                                       释放自己的占用；--close 立即关闭实例
  browser close   [--json]                             关闭实例（幂等）

holder 默认取环境变量 BEECODEAI_SESSION_CONTEXT 里的 agentId/taskId，拼成
agent-<agentId>/task-<taskId>；解析不到时用 --holder 显式传入。
--close 立即关闭实例，--timeout 只决定「没有流量时占用保留多久」，
--force 强取别人正在用的实例（确认对方不用了再用）。
--width/--height 是视口 CSS 像素（截图是宽高各 2 倍），可只带一边；不带就不要求尺寸：
有实例就复用（--json 里给实际视口），没有实例则按手机屏幕物理分辨率建。
只带一边时另一边沿用当前实例，没有实例时用屏幕那一维。尺寸和实例不同会重建实例
（页面回 about:blank、旧 CDP 地址失效），start / close 不检查 holder；上限由这台手机的编码器决定。
控制端口和 controlToken 取自 ~/.beecodeai/local-control.json（和 screen 共用）。`

/** CLI 只输出事实和下一步；错误用退出码区分场景，脚本按退出码分支。 */
export class CliError extends Error {
	constructor(message, exitCode = EXIT_USAGE) {
		super(message)
		this.name = 'CliError'
		this.exitCode = exitCode
	}
}

export function parseDuration(text) {
	if (typeof text !== 'string' || !text.trim()) throw new CliError('--timeout 需要时长，例如 5m、30s、500ms')
	const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim())
	if (!match) throw new CliError(`无法识别时长「${text}」，用 500ms / 30s / 5m / 1h`)
	const value = Number.parseInt(match[1], 10)
	const unit = match[2] ?? 'ms'
	const factor = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000
	const ms = value * factor
	if (!Number.isSafeInteger(ms) || ms <= 0) throw new CliError('--timeout 必须是正数时长')
	return ms
}

/** 视口边长：正整数 CSS 像素；范围（编码器上限）由服务端一处判定，CLI 只拦语法。 */
export function parseDimension(text, flag) {
	if (typeof text !== 'string' || !/^\d+$/.test(text.trim())) {
		throw new CliError(`${flag} 需要正整数（CSS 像素）`)
	}
	const value = Number.parseInt(text.trim(), 10)
	if (!Number.isSafeInteger(value) || value <= 0) throw new CliError(`${flag} 需要正整数（CSS 像素）`)
	return value
}

/** 身份只取 agentId/taskId；解析不到就让调用方显式传 --holder，不猜。 */
export function holderFromContext(encoded) {
	if (typeof encoded !== 'string' || !encoded) {
		throw new CliError('没有 BEECODEAI_SESSION_CONTEXT，无法确定 holder：请用 --holder 指定', EXIT_USAGE)
	}
	let payload
	try {
		payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
	} catch {
		throw new CliError('BEECODEAI_SESSION_CONTEXT 不是有效的 base64url JSON：请用 --holder 指定', EXIT_USAGE)
	}
	const agentId = payload?.agentId
	const taskId = payload?.taskId
	if (!Number.isSafeInteger(agentId) || agentId <= 0 || !Number.isSafeInteger(taskId) || taskId <= 0) {
		throw new CliError('BEECODEAI_SESSION_CONTEXT 缺少 agentId/taskId：请用 --holder 指定', EXIT_USAGE)
	}
	return `agent-${agentId}/task-${taskId}`
}

/** 参数值不能缺、也不能把下一个选项当成值（--holder --json 会静默把 --json 当 holder）。 */
function flagValue(argv, index, flag) {
	return nonEmptyFlagValue(argv[index], flag)
}

function nonEmptyFlagValue(value, flag) {
	if (typeof value !== 'string' || !value || value.startsWith('-')) throw new CliError(`${flag} 需要一个值`)
	return value
}

export function parseArgs(argv) {
	const args = { command: null, holder: null, timeoutMs: DEFAULT_TIMEOUT_MS, force: false, close: false, json: false, help: false, width: null, height: null }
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
		} else if (arg === '--close') {
			args.close = true
			seen.add('close')
		} else if (arg === '--holder') {
			args.holder = flagValue(argv, ++index, '--holder')
			seen.add('holder')
		} else if (arg.startsWith('--holder=')) {
			args.holder = nonEmptyFlagValue(arg.slice('--holder='.length), '--holder')
			seen.add('holder')
		} else if (arg === '--timeout') {
			args.timeoutMs = parseDuration(flagValue(argv, ++index, '--timeout'))
			seen.add('timeout')
		} else if (arg.startsWith('--timeout=')) {
			args.timeoutMs = parseDuration(arg.slice('--timeout='.length))
			seen.add('timeout')
		} else if (arg === '--width') {
			args.width = parseDimension(flagValue(argv, ++index, '--width'), '--width')
			seen.add('width')
		} else if (arg.startsWith('--width=')) {
			args.width = parseDimension(arg.slice('--width='.length), '--width')
			seen.add('width')
		} else if (arg === '--height') {
			args.height = parseDimension(flagValue(argv, ++index, '--height'), '--height')
			seen.add('height')
		} else if (arg.startsWith('--height=')) {
			args.height = parseDimension(arg.slice('--height='.length), '--height')
			seen.add('height')
		} else if (arg.startsWith('-')) {
			throw new CliError(`未知参数：${arg}`)
		} else if (args.command === null) {
			args.command = arg
		} else {
			throw new CliError(`多余的参数：${arg}`)
		}
	}
	if (args.help) return args
	if (!args.command) throw new CliError('缺少命令：start / acquire / release / close')
	if (!COMMANDS.has(args.command)) throw new CliError(`未知命令：${args.command}`)
	const allowed = new Set(COMMAND_FLAGS[args.command])
	for (const name of ['holder', 'timeout', 'force', 'close', 'width', 'height']) {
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

export function request(discovery, action, body) {
	return new Promise((resolve, reject) => {
		const payload = Buffer.from(JSON.stringify(body ?? {}), 'utf8')
		const req = http.request(
			{
				host: '127.0.0.1',
				port: discovery.controlPort,
				path: `/api/browser/${action}`,
				method: 'POST',
				headers: {
					Authorization: `Bearer ${discovery.controlToken}`,
					'Content-Type': 'application/json',
					'Content-Length': payload.length,
				},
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
		req.end(payload)
	})
}

function formatTime(ms) {
	const date = new Date(ms)
	const pad = (value) => String(value).padStart(2, '0')
	return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

function failFromResponse(status, body, discoveryFile) {
	const code = typeof body?.code === 'string' ? body.code : 'UnknownError'
	const message = typeof body?.message === 'string' && body.message ? body.message : `控制面返回 HTTP ${status}`
	if (code === 'BrowserBusy') {
		const holder = body?.data?.holder
		const expiresAt = body?.data?.expiresAt
		const until = Number.isFinite(expiresAt) ? `（至 ${formatTime(expiresAt)}）` : ''
		// 控制面把 holder 放在 data 里；没有 data 时用服务端 message（已经带了占用者）。
		const text = holder ? `实例已被 ${holder} 占用${until}` : message
		throw new CliError(text, EXIT_BUSY)
	}
	if (code === 'BrowserUnavailable') throw new CliError(message + '：稍后重试；App 会自动恢复', EXIT_UNAVAILABLE)
	if (code === 'BrowserUnsupported') throw new CliError(message + '：升级系统后再试', EXIT_UNSUPPORTED)
	if (code === 'AuthenticationRequired') {
		throw new CliError(message + '：检查 ' + discoveryFile + ' 里的 controlToken', EXIT_UNAUTHORIZED)
	}
	throw new CliError(`${message}（${code}）`, EXIT_USAGE)
}

/** 默认输出面向人：成功只给地址或一句状态；--json 给程序完整结果。 */
export function renderText(command, result) {
	switch (command) {
		case 'start':
		case 'acquire':
			return result.url
		case 'release':
			if (result.closed) return '已关闭实例'
			if (result.released) return '已释放占用'
			if (!result.holder) return '没有占用'
			return `未释放：当前由 ${result.holder} 占用` + (Number.isFinite(result.expiresAt) ? `（至 ${formatTime(result.expiresAt)}）` : '')
		case 'close':
			return '已关闭实例'
		default:
			return ''
	}
}

export async function main(argv, env = process.env, io = process) {
	const args = parseArgs(argv)
	if (args.help) {
		io.stdout.write(USAGE + '\n')
		return 0
	}
	const discovery = readDiscovery(discoveryPath(env.HOME || homedir()))
	let body = {}
	if (args.command === 'start' || args.command === 'acquire') {
		// 不带的维度不放进请求体：服务端按「不要求」处理，有实例复用、没有就按屏幕建。
		const size = {}
		if (args.width !== null) size.width = args.width
		if (args.height !== null) size.height = args.height
		if (args.command === 'start') {
			body = size
		} else {
			const holder = args.holder ?? holderFromContext(env.BEECODEAI_SESSION_CONTEXT)
			body = { holder, timeoutMs: args.timeoutMs, force: args.force, ...size }
		}
	} else if (args.command === 'release') {
		const holder = args.holder ?? holderFromContext(env.BEECODEAI_SESSION_CONTEXT)
		body = { holder, close: args.close }
	}
	const { status, body: responseBody } = await request(discovery, args.command, body)
	if (status >= 400) failFromResponse(status, responseBody, discoveryPath(env.HOME || homedir()))
	if (args.json) {
		io.stdout.write(JSON.stringify(responseBody) + '\n')
	} else {
		io.stdout.write(renderText(args.command, responseBody) + '\n')
	}
	if (args.command === 'release' && !responseBody.released && responseBody.holder) return EXIT_BUSY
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
