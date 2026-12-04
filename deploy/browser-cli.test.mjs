import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	CliError,
	discoveryPath,
	holderFromContext,
	main,
	parseArgs,
	parseDuration,
	readDiscovery,
	renderText,
} from './android-runtime/browser/browser.mjs'

function fakeIo() {
	const output = []
	return {
		output,
		io: { stdout: { write: (text) => output.push(text) } },
	}
}

test('parseDuration 接受常用时长单位', () => {
	assert.equal(parseDuration('5m'), 300_000)
	assert.equal(parseDuration('30s'), 30_000)
	assert.equal(parseDuration('500ms'), 500)
	assert.equal(parseDuration('1h'), 3_600_000)
	assert.throws(() => parseDuration('5x'), CliError)
	assert.throws(() => parseDuration(''), CliError)
})

test('parseArgs 解析命令与参数', () => {
	const acquire = parseArgs(['acquire', '--timeout', '1m', '--holder', 'agent-1/task-2', '--json'])
	assert.equal(acquire.command, 'acquire')
	assert.equal(acquire.timeoutMs, 60_000)
	assert.equal(acquire.holder, 'agent-1/task-2')
	assert.equal(acquire.json, true)

	const release = parseArgs(['release', '--close'])
	assert.equal(release.close, true)
	assert.equal(release.command, 'release')

	const forced = parseArgs(['acquire', '--force'])
	assert.equal(forced.force, true)
	assert.equal(forced.timeoutMs, 300_000)

	assert.throws(() => parseArgs(['start', '--close']), CliError)
	assert.throws(() => parseArgs(['unknown']), CliError)
	assert.throws(() => parseArgs(['start', '--wat']), CliError)
})

test('parseArgs 不接受与命令无关的参数，也不把选项当成值', () => {
	// --holder 只用于 acquire / release，--timeout / --force 只用于 acquire
	assert.throws(() => parseArgs(['start', '--holder', 'agent-1/task-2']), CliError)
	assert.throws(() => parseArgs(['close', '--timeout', '1m']), CliError)
	assert.throws(() => parseArgs(['release', '--timeout', '1m']), CliError)
	assert.throws(() => parseArgs(['start', '--force']), CliError)
	assert.throws(() => parseArgs(['release', '--force']), CliError)
	assert.throws(() => parseArgs(['close', '--force']), CliError)
	// 缺值或把下一个选项当值
	assert.throws(() => parseArgs(['acquire', '--holder', '--json']), CliError)
	assert.throws(() => parseArgs(['acquire', '--holder=']), CliError)
	assert.throws(() => parseArgs(['acquire', '--timeout']), CliError)
	assert.equal(parseArgs(['acquire', '--holder', 'agent-1/task-2']).holder, 'agent-1/task-2')
})

test('holder 只取 agentId/taskId 拼接', () => {
	const encoded = Buffer.from(JSON.stringify({ agentId: 75, taskId: 45340 })).toString('base64url')
	assert.equal(holderFromContext(encoded), 'agent-75/task-45340')
	assert.throws(() => holderFromContext(Buffer.from('{"agentId":75}').toString('base64url')), CliError)
	assert.throws(() => holderFromContext(undefined), CliError)
})

test('默认输出只给地址或状态', () => {
	assert.equal(renderText('start', { url: 'ws://x', holder: null }), 'ws://x')
	assert.equal(renderText('release', { released: true, closed: false }), '已释放占用')
	assert.equal(renderText('release', { released: false, closed: false, holder: null }), '没有占用')
	assert.match(renderText('release', { released: false, closed: false, holder: 'agent-1/task-2', expiresAt: 1 }), /^未释放：当前由 agent-1\/task-2 占用/)
	assert.equal(renderText('close', { closed: true }), '已关闭实例')
})

test('发现文件缺失时报「服务没有运行」', () => {
	const home = mkdtempSync(join(tmpdir(), 'browser-cli-'))
	try {
		assert.equal(discoveryPath(home), join(home, '.beecodeai/local-control.json'))
		assert.throws(() => readDiscovery(discoveryPath(home)), (error) => error instanceof CliError && error.exitCode === 4)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

async function withControl(handler, run) {
	const server = http.createServer(handler)
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const home = mkdtempSync(join(tmpdir(), 'browser-cli-'))
	mkdirSync(join(home, '.beecodeai'), { recursive: true })
	writeFileSync(
		join(home, '.beecodeai/local-control.json'),
		JSON.stringify({ version: 1, controlPort: server.address().port, controlToken: 'token-value' }),
	)
	try {
		return await run(home)
	} finally {
		await new Promise((resolve) => server.close(resolve))
		rmSync(home, { recursive: true, force: true })
	}
}

test('start 带上 controlToken 并输出地址', async () => {
	let seen = null
	await withControl(
		(request, response) => {
			seen = { url: request.url, auth: request.headers.authorization, method: request.method }
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ url: 'ws://127.0.0.1:1/devtools/browser?token=t', holder: null }))
		},
		async (home) => {
			const { io, output } = fakeIo()
			const code = await main(['start'], { HOME: home }, io)
			assert.equal(code, 0)
			assert.equal(output.join(''), 'ws://127.0.0.1:1/devtools/browser?token=t\n')
			assert.deepEqual(seen, {
				url: '/api/browser/start',
				auth: 'Bearer token-value',
				method: 'POST',
			})
		},
	)
})

test('被占用时按 BrowserBusy 退出并报出 holder', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(400, { 'content-type': 'application/json' })
			response.end(
				JSON.stringify({
					code: 'BrowserBusy',
					message: '实例已被占用：agent-1/task-2',
					data: { holder: 'agent-1/task-2', expiresAt: 1796060000000 },
				}),
			)
		},
		async (home) => {
			const { io } = fakeIo()
			await assert.rejects(
				main(['acquire', '--holder', 'agent-9/task-9'], { HOME: home }, io),
				(error) => error instanceof CliError && error.exitCode === 2 && /agent-1\/task-2/.test(error.message),
			)
		},
	)
})

test('被占用时控制面没带 data：用 message 里的占用者，不能只说「其他 holder」', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(400, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ code: 'BrowserBusy', message: '实例已被占用：agent-3/task-7' }))
		},
		async (home) => {
			await assert.rejects(
				main(['acquire', '--holder', 'agent-9/task-9'], { HOME: home }, fakeIo().io),
				(error) => error instanceof CliError && error.exitCode === 2 && /agent-3\/task-7/.test(error.message),
			)
		},
	)
})

test('acquire 把 holder / timeout / force 平铺进请求体', async () => {
	const context = Buffer.from(JSON.stringify({ agentId: 75, taskId: 45355 })).toString('base64url')
	const bodies = []
	await withControl(
		async (request, response) => {
			const chunks = []
			for await (const chunk of request) chunks.push(chunk)
			bodies.push({ url: request.url, method: request.method, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ url: 'ws://127.0.0.1:1/devtools/browser?token=t', holder: 'agent-75/task-45355', expiresAt: 1 }))
		},
		async (home) => {
			const env = { HOME: home, BEECODEAI_SESSION_CONTEXT: context }
			assert.equal(await main(['acquire', '--timeout', '1m', '--force'], env, fakeIo().io), 0)
			assert.equal(await main(['acquire'], env, fakeIo().io), 0)
			assert.deepEqual(bodies, [
				{ url: '/api/browser/acquire', method: 'POST', body: { holder: 'agent-75/task-45355', timeoutMs: 60_000, force: true } },
				{ url: '/api/browser/acquire', method: 'POST', body: { holder: 'agent-75/task-45355', timeoutMs: 300_000, force: false } },
			])
		},
	)
})

test('实例不可用按 BrowserUnavailable 退出，不混成用法错误', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(400, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ code: 'BrowserUnavailable', message: 'WebView 调试通道没有就绪' }))
		},
		async (home) => {
			const { io } = fakeIo()
			await assert.rejects(
				main(['start'], { HOME: home }, io),
				(error) =>
					error instanceof CliError &&
					error.exitCode === 6 &&
					/WebView 调试通道没有就绪/.test(error.message) &&
					/App 会自动恢复/.test(error.message),
			)
		},
	)
})

test('401 提示里给出实际读取的发现文件路径', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(401, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ code: 'AuthenticationRequired', message: 'controlToken 不匹配' }))
		},
		async (home) => {
			const { io } = fakeIo()
			await assert.rejects(
				main(['start'], { HOME: home }, io),
				(error) => error instanceof CliError && error.exitCode === 5 && error.message.includes(home),
			)
		},
	)
})

test('--json 输出控制面原始结果', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ released: false, closed: false, holder: 'agent-1/task-2', expiresAt: 1 }))
		},
		async (home) => {
			const { io, output } = fakeIo()
			const code = await main(['release', '--holder', 'agent-9/task-9', '--json'], { HOME: home }, io)
			assert.equal(code, 2)
			assert.equal(
				output.join(''),
				JSON.stringify({ released: false, closed: false, holder: 'agent-1/task-2', expiresAt: 1 }) + '\n',
			)
		},
	)
})
