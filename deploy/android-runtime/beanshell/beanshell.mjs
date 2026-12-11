#!/usr/bin/env node
// 在 App 内运行 BeanShell 脚本。Android 14+ only；控制面复用 local-control.json。
import { existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const DEFAULT_TIMEOUT_MS = 180_000
const MAX_TIMEOUT_MS = 3_600_000
const MAX_CODE_BYTES = 1_048_576
const EXIT_USAGE = 1
const EXIT_SCRIPT = 2
const EXIT_UNSUPPORTED = 4
const EXIT_TIMEOUT = 5
const EXIT_UNREACHABLE = 6

const USAGE = [
	'用法：',
	'  beanshell run <codefile> [--timeout 3m] [--json]',
	'',
	'在 App 内运行 BeanShell 脚本。仅 Android 14 及以上可用；Android 10-13 会报不支持。',
	'脚本可以使用 App 已授予的权限；权限需要用户在系统设置里授予。',
	'',
	'  run       运行脚本文件；不支持 stdin',
	'  --timeout 脚本最长运行时间，默认 3m，最大 1h',
	'  --json    输出 JSON；文本与 JSON 是同一份数据',
	'',
	'退出码：',
	'  0 成功',
	'  1 用法错误',
	'  2 脚本报错',
	'  4 脚本引擎不可用 / Android 14 以下',
	'  5 超时',
	'  6 连不上控制面或鉴权失败',
].join('\n')

export class CliError extends Error {
	constructor(message, exitCode = EXIT_USAGE) {
		super(message)
		this.name = 'CliError'
		this.exitCode = exitCode
	}
}

export function parseDuration(text) {
	if (typeof text !== 'string' || !text.trim()) throw new CliError('--timeout 需要时长，例如 3m、30s、1h')
	const match = /^(\d+)(ms|s|m|h)?$/.exec(text.trim())
	if (!match) throw new CliError('无法识别时长「' + text + '」，用 500ms / 30s / 3m / 1h')
	const value = Number.parseInt(match[1], 10)
	const unit = match[2] ?? 'ms'
	const factor = unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : 3_600_000
	const ms = value * factor
	if (!Number.isSafeInteger(ms) || ms <= 0) throw new CliError('--timeout 必须是正数时长')
	if (ms > MAX_TIMEOUT_MS) throw new CliError('--timeout 最大 1h')
	return ms
}

export function parseArgs(argv) {
	const args = { command: null, codefile: null, timeoutMs: DEFAULT_TIMEOUT_MS, json: false, help: false }
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index]
		if (arg === '--help' || arg === '-h') {
			args.help = true
		} else if (arg === '--json') {
			args.json = true
		} else if (arg === '--timeout') {
			if (index + 1 >= argv.length || argv[index + 1].startsWith('-')) {
				throw new CliError('--timeout 需要一个值')
			}
			args.timeoutMs = parseDuration(argv[++index])
		} else if (arg.startsWith('--timeout=')) {
			args.timeoutMs = parseDuration(arg.slice('--timeout='.length))
		} else if (arg.startsWith('-')) {
			throw new CliError('未知参数：' + arg)
		} else if (args.command === null) {
			args.command = arg
		} else if (args.codefile === null) {
			args.codefile = arg
		} else {
			throw new CliError('多余的参数：' + arg)
		}
	}
	if (args.help) return args
	if (args.command !== 'run') throw new CliError('用法：beanshell run <codefile> [--timeout 3m] [--json]')
	if (!args.codefile) throw new CliError('缺少 codefile；不支持 stdin')
	if (args.codefile === '-') throw new CliError('不支持 stdin：请传入脚本文件')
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

export function request(discovery, body, timeoutMs) {
	return new Promise((resolve, reject) => {
		const payload = Buffer.from(JSON.stringify(body), 'utf8')
		const req = http.request(
			{
				host: '127.0.0.1',
				port: discovery.controlPort,
				path: '/api/script/run',
				method: 'POST',
				headers: {
					Authorization: 'Bearer ' + discovery.controlToken,
					'Content-Type': 'application/json',
					'Content-Length': payload.length,
				},
				timeout: timeoutMs + 15_000,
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
			reject(new CliError('脚本超过 ' + Math.round(timeoutMs / 1000) + ' 秒没有返回；脚本引擎可能正在重启', EXIT_TIMEOUT))
			req.destroy()
		})
		req.on('error', (error) => {
			reject(new CliError('无法连接本机控制面（127.0.0.1:' + discovery.controlPort + '）：' + error.message, EXIT_UNREACHABLE))
		})
		req.end(payload)
	})
}

function failFromResponse(status, body) {
	const code = typeof body?.code === 'string' ? body.code : 'UnknownError'
	const message = typeof body?.message === 'string' && body.message ? body.message : '控制面返回 HTTP ' + status
	if (code === 'Unsupported' || status === 501) {
		throw new CliError(
			message.includes('Android 14') ? message : message + '（需要 Android 14 及以上）',
			EXIT_UNSUPPORTED,
		)
	}
	if (code === 'ScriptUnavailable' || status === 503) {
		throw new CliError(message + '：等 1-2 秒重试；持续不可用请用户重启本机服务', EXIT_UNSUPPORTED)
	}
	if (status === 401 || code === 'AuthenticationRequired') {
		throw new CliError(message + '：检查 local-control.json 里的 controlToken', EXIT_UNREACHABLE)
	}
	throw new CliError(message + '（' + code + '）', EXIT_USAGE)
}

export function renderText(result) {
	let output = typeof result?.stdout === 'string' ? result.stdout : ''
	if (result?.ok === false && result?.error) {
		output += 'error: ' + (result.error.message || '脚本执行失败') + '\n'
		if (result.error.trace) output += result.error.trace.endsWith('\n') ? result.error.trace : result.error.trace + '\n'
	} else if (result?.result !== null && result?.result !== undefined) {
		output += 'result: ' + result.result + '\n'
	}
	return output
}

export async function main(argv, env = process.env, io = process) {
	const args = parseArgs(argv)
	if (args.help) {
		io.stdout.write(USAGE + '\n')
		return 0
	}
	let stat
	try {
		stat = statSync(args.codefile)
	} catch (error) {
		throw new CliError('无法读取脚本文件：' + error.message, EXIT_USAGE)
	}
	if (!stat.isFile()) throw new CliError('不是文件：' + args.codefile, EXIT_USAGE)
	if (stat.size > MAX_CODE_BYTES) throw new CliError('脚本文件超过 1MB', EXIT_USAGE)
	const code = readFileSync(args.codefile, 'utf8')
	const discovery = readDiscovery(discoveryPath(env.HOME || homedir()))
	const { status, body } = await request(discovery, { code, cwd: process.cwd(), timeoutMs: args.timeoutMs }, args.timeoutMs)
	if (status >= 400) {
		if (args.json) {
			io.stdout.write(JSON.stringify(body) + '\n')
			if (status === 400) return EXIT_USAGE
			if (status === 401) return EXIT_UNREACHABLE
			return EXIT_UNSUPPORTED
		}
		failFromResponse(status, body)
	}
	if (args.json) {
		io.stdout.write(JSON.stringify(body) + '\n')
	} else {
		const text = renderText(body)
		if (text) io.stdout.write(text)
	}
	if (body?.ok === false) {
		return body?.error?.code === 'Timeout' ? EXIT_TIMEOUT : EXIT_SCRIPT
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
