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
} from './android-runtime/screen/screen.mjs'

function fakeIo() {
	const output = []
	return {
		output,
		io: { stdout: { write: (text) => output.push(text) } },
	}
}

/** holder 和 browser 同一套：只取 agentId/taskId。 */
function sessionContext(agentId = 75, taskId = 45355) {
	return Buffer.from(JSON.stringify({ agentId, taskId })).toString('base64url')
}

async function readBody(request) {
	const chunks = []
	for await (const chunk of request) chunks.push(chunk)
	return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

/** 起一个假的本机控制面，把发现文件写进临时 HOME；run 拿到 home 和完整 env。 */
async function withControl(handler, run) {
	const server = http.createServer(handler)
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const home = mkdtempSync(join(tmpdir(), 'screen-cli-'))
	mkdirSync(join(home, '.beecodeai'), { recursive: true })
	writeFileSync(
		join(home, '.beecodeai/local-control.json'),
		JSON.stringify({ version: 1, controlPort: server.address().port, controlToken: 'token-value' }),
	)
	const env = { HOME: home, BEECODEAI_SESSION_CONTEXT: sessionContext() }
	try {
		return await run(home, env)
	} finally {
		await new Promise((resolve) => server.close(resolve))
		rmSync(home, { recursive: true, force: true })
	}
}

test('parseDuration 接受常用时长单位', () => {
	assert.equal(parseDuration('30m'), 1_800_000)
	assert.equal(parseDuration('30s'), 30_000)
	assert.equal(parseDuration('500ms'), 500)
	assert.equal(parseDuration('1h'), 3_600_000)
	assert.throws(() => parseDuration('30x'), CliError)
	assert.throws(() => parseDuration(''), CliError)
})

test('parseArgs 解析命令与参数', () => {
	const acquire = parseArgs(['acquire', '--timeout', '1m', '--force', '--json'])
	assert.equal(acquire.command, 'acquire')
	assert.equal(acquire.timeoutMs, 60_000)
	assert.equal(acquire.force, true)
	assert.equal(acquire.json, true)

	const display = parseArgs(['display-id', '--json'])
	assert.equal(display.command, 'display-id')
	assert.equal(display.json, true)

	assert.equal(parseArgs(['acquire']).timeoutMs, 30 * 60_000)
	assert.equal(parseArgs(['acquire']).force, false)
	assert.throws(() => parseArgs([]), CliError)
	assert.throws(() => parseArgs(['status']), CliError)
	assert.throws(() => parseArgs(['start']), CliError)
	assert.throws(() => parseArgs(['acquire', '--wat']), CliError)
	assert.throws(() => parseArgs(['acquire', '--timeout']), CliError)
	assert.throws(() => parseArgs(['acquire', '--timeout', '--json']), CliError)
})

test('parseArgs 不接受与命令无关的参数', () => {
	// --timeout / --force 只用于 acquire
	assert.throws(() => parseArgs(['release', '--timeout', '1m']), CliError)
	assert.throws(() => parseArgs(['close', '--timeout', '1m']), CliError)
	assert.throws(() => parseArgs(['display-id', '--timeout', '1m']), CliError)
	assert.throws(() => parseArgs(['release', '--force']), CliError)
	assert.throws(() => parseArgs(['close', '--force']), CliError)
	assert.throws(() => parseArgs(['display-id', '--force']), CliError)
})

test('holder 只取 agentId/taskId 拼接', () => {
	assert.equal(holderFromContext(sessionContext()), 'agent-75/task-45355')
	assert.throws(() => holderFromContext(Buffer.from('{"agentId":75}').toString('base64url')), CliError)
	assert.throws(() => holderFromContext(undefined), CliError)
	assert.throws(() => holderFromContext('not-base64-json'), CliError)
})

test('默认输出只给 displayId，release / close 成功无输出', () => {
	assert.equal(renderText('acquire', { displayId: 4 }), '4')
	assert.equal(renderText('display-id', { displayId: 4, holder: 'agent-75/task-45355' }), '4')
	assert.equal(renderText('display-id', { displayId: null, holder: null }), 'null')
	assert.equal(renderText('release', { released: true, holder: 'agent-75/task-45355' }), '')
	assert.equal(renderText('close', { closed: true }), '')
})

test('发现文件缺失时报「本机服务没有运行」并退出 4', () => {
	const home = mkdtempSync(join(tmpdir(), 'screen-cli-'))
	try {
		assert.equal(discoveryPath(home), join(home, '.beecodeai/local-control.json'))
		assert.throws(
			() => readDiscovery(discoveryPath(home)),
			(error) => error instanceof CliError && error.exitCode === 4,
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('控制端口不可达时退出 4', async () => {
	const server = http.createServer()
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const port = server.address().port
	await new Promise((resolve) => server.close(resolve))
	const home = mkdtempSync(join(tmpdir(), 'screen-cli-'))
	mkdirSync(join(home, '.beecodeai'), { recursive: true })
	writeFileSync(join(home, '.beecodeai/local-control.json'), JSON.stringify({ controlPort: port, controlToken: 'token-value' }))
	try {
		const env = { HOME: home, BEECODEAI_SESSION_CONTEXT: sessionContext() }
		await assert.rejects(
			main(['display-id'], env, fakeIo().io),
			(error) => error instanceof CliError && error.exitCode === 4 && /127\.0\.0\.1/.test(error.message),
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('acquire 带上 holder / timeout / force 平铺进请求体', async () => {
	const bodies = []
	await withControl(
		async (request, response) => {
			bodies.push({ url: request.url, method: request.method, auth: request.headers.authorization, body: await readBody(request) })
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ displayId: 4, width: 1220, height: 2712, holder: 'agent-75/task-45355', expiresAt: 1 }))
		},
		async (home, env) => {
			const first = fakeIo()
			assert.equal(await main(['acquire', '--timeout', '30m', '--force'], env, first.io), 0)
			assert.equal(first.output.join(''), '4\n')
			const second = fakeIo()
			assert.equal(await main(['acquire'], env, second.io), 0)
			assert.deepEqual(bodies, [
				{ url: '/api/screen/acquire', method: 'POST', auth: 'Bearer token-value', body: { holder: 'agent-75/task-45355', timeoutMs: 1_800_000, force: true } },
				{ url: '/api/screen/acquire', method: 'POST', auth: 'Bearer token-value', body: { holder: 'agent-75/task-45355', timeoutMs: 1_800_000, force: false } },
			])
		},
	)
})

test('display-id 是 GET + query，默认输出和 --json 是同一份数据', async () => {
	const state = { displayId: 4, holder: 'agent-75/task-45355', workDir: '/data/local/tmp/beecodeai/com.beecodeai.app' }
	const seen = []
	await withControl(
		(request, response) => {
			seen.push({ url: request.url, method: request.method, auth: request.headers.authorization })
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify(state))
		},
		async (home, env) => {
			const text = fakeIo()
			assert.equal(await main(['display-id'], env, text.io), 0)
			assert.equal(text.output.join(''), '4\n')
			const json = fakeIo()
			assert.equal(await main(['display-id', '--json'], env, json.io), 0)
			assert.equal(json.output.join(''), JSON.stringify(state) + '\n')
			assert.deepEqual(seen, [
				{ url: '/api/screen/display-id?holder=agent-75%2Ftask-45355', method: 'GET', auth: 'Bearer token-value' },
				{ url: '/api/screen/display-id?holder=agent-75%2Ftask-45355', method: 'GET', auth: 'Bearer token-value' },
			])
		},
	)
})

test('没屏时 display-id 返回 null，退出码 0', async () => {
	const state = { displayId: null, holder: null, workDir: '/data/local/tmp/beecodeai/com.beecodeai.app' }
	await withControl(
		(request, response) => {
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify(state))
		},
		async (home, env) => {
			const text = fakeIo()
			assert.equal(await main(['display-id'], env, text.io), 0)
			assert.equal(text.output.join(''), 'null\n')
			const json = fakeIo()
			assert.equal(await main(['display-id', '--json'], env, json.io), 0)
			assert.equal(json.output.join(''), JSON.stringify(state) + '\n')
		},
	)
})

test('release 非持有者不报错，成功无输出', async () => {
	const payload = { released: false, holder: 'agent-1/task-2', expiresAt: 1 }
	await withControl(
		(request, response) => {
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify(payload))
		},
		async (home, env) => {
			const text = fakeIo()
			assert.equal(await main(['release'], env, text.io), 0)
			assert.equal(text.output.join(''), '')
			const json = fakeIo()
			assert.equal(await main(['release', '--json'], env, json.io), 0)
			assert.equal(json.output.join(''), JSON.stringify(payload) + '\n')
		},
	)
})

test('close 只关自己的屏：非持有者报占用（退出码 2）', async () => {
	await withControl(
		(request, response) => {
			response.writeHead(400, { 'content-type': 'application/json' })
			response.end(
				JSON.stringify({
					code: 'ScreenBusy',
					message: '虚拟屏幕已被占用',
					data: { holder: 'agent-1/task-2', expiresAt: 1796060000000 },
				}),
			)
		},
		async (home, env) => {
			await assert.rejects(
				main(['close'], env, fakeIo().io),
				(error) => error instanceof CliError && error.exitCode === 2 && /agent-1\/task-2/.test(error.message),
			)
			await assert.rejects(
				main(['acquire'], env, fakeIo().io),
				(error) => error instanceof CliError && error.exitCode === 2 && /--force/.test(error.message),
			)
		},
	)
})

const FAILURES = [
	['InvalidParams', 400, 1],
	['ScreenBusy', 400, 2],
	['ScreenUnsupported', 400, 3],
	['ScreenStartFailed', 400, 6],
	['DeviceNotConnected', 400, 7],
	['ScreenNotOpen', 400, 8],
	['AuthenticationRequired', 401, 5],
]

for (const [code, status, exitCode] of FAILURES) {
	test(`${code} 映射到退出码 ${exitCode}`, async () => {
		await withControl(
			(request, response) => {
				response.writeHead(status, { 'content-type': 'application/json' })
				response.end(
					JSON.stringify({
						code,
						message: '控制面错误：' + code,
						data: { holder: 'agent-1/task-2', expiresAt: 1796060000000 },
					}),
				)
			},
			async (home, env) => {
				await assert.rejects(
					main(['acquire'], env, fakeIo().io),
					(error) => error instanceof CliError && error.exitCode === exitCode,
				)
				if (code === 'AuthenticationRequired') {
					await assert.rejects(
						main(['acquire'], env, fakeIo().io),
						(error) => error instanceof CliError && error.message.includes(home),
					)
				}
			},
		)
	})
}
