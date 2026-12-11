import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	CliError,
	discoveryPath,
	main,
	parseArgs,
	parseDuration,
	readDiscovery,
	renderText,
} from './android-runtime/beanshell/beanshell.mjs'

function fakeIo() {
	const output = []
	return { output, io: { stdout: { write: (text) => output.push(text) } } }
}

async function readBody(request) {
	const chunks = []
	for await (const chunk of request) chunks.push(chunk)
	return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}

async function withControl(handler, run) {
	const server = http.createServer(handler)
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
	const home = mkdtempSync(join(tmpdir(), 'beanshell-cli-'))
	mkdirSync(join(home, '.beecodeai'), { recursive: true })
	writeFileSync(
		join(home, '.beecodeai/local-control.json'),
		JSON.stringify({ controlPort: server.address().port, controlToken: 'token-value' }),
	)
	const codefile = join(home, 'a.bsh')
	writeFileSync(codefile, 'print("hi"); 1 + 1;')
	try {
		return await run(home, { HOME: home }, codefile)
	} finally {
		await new Promise((resolve) => server.close(resolve))
		rmSync(home, { recursive: true, force: true })
	}
}

test('parseDuration 默认/上限/单位', () => {
	assert.equal(parseDuration('3m'), 180_000)
	assert.equal(parseDuration('1h'), 3_600_000)
	assert.throws(() => parseDuration('61m'), CliError)
	assert.throws(() => parseDuration('0s'), CliError)
	assert.throws(() => parseDuration('nope'), CliError)
})

test('parseArgs 只接受 run + codefile', () => {
	const args = parseArgs(['run', 'a.bsh', '--timeout', '3m', '--json'])
	assert.equal(args.command, 'run')
	assert.equal(args.codefile, 'a.bsh')
	assert.equal(args.timeoutMs, 180_000)
	assert.equal(args.json, true)
	assert.throws(() => parseArgs(['run']), CliError)
	assert.throws(() => parseArgs(['run', '-']), CliError)
	assert.throws(() => parseArgs(['status']), CliError)
	assert.throws(() => parseArgs(['run', 'a', 'b']), CliError)
	assert.throws(() => parseArgs(['run', 'a', '--timeout']), CliError)
})

test('发现文件缺失退出 6', () => {
	const home = mkdtempSync(join(tmpdir(), 'beanshell-cli-'))
	try {
		assert.equal(discoveryPath(home), join(home, '.beecodeai/local-control.json'))
		assert.throws(() => readDiscovery(discoveryPath(home)), (error) => error instanceof CliError && error.exitCode === 6)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('run 发送 code/cwd/timeout，文本输出 stdout + result', async () => {
	const bodies = []
	await withControl(
		async (request, response) => {
			bodies.push({ url: request.url, method: request.method, auth: request.headers.authorization, body: await readBody(request) })
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify({ ok: true, stdout: 'hi\n', result: '2', error: null, durationMs: 1 }))
		},
		async (home, env, codefile) => {
			const io = fakeIo()
			assert.equal(await main(['run', codefile], env, io.io), 0)
			assert.equal(io.output.join(''), 'hi\nresult: 2\n')
			assert.equal(bodies[0].url, '/api/script/run')
			assert.equal(bodies[0].auth, 'Bearer token-value')
			assert.equal(bodies[0].body.code, 'print("hi"); 1 + 1;')
			assert.equal(bodies[0].body.cwd, process.cwd())
			assert.equal(bodies[0].body.timeoutMs, 180_000)
		},
	)
})

test('--json 与文本同数据，脚本错误退出 2', async () => {
	const payload = { ok: false, stdout: 'x\n', result: null, error: { code: 'ScriptError', message: 'boom', trace: 'at a.bsh:1' }, durationMs: 3 }
	await withControl(
		(_request, response) => {
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify(payload))
		},
		async (home, env, codefile) => {
			const text = fakeIo()
			assert.equal(await main(['run', codefile], env, text.io), 2)
			assert.match(text.output.join(''), /error: boom/)
			const json = fakeIo()
			assert.equal(await main(['run', codefile, '--json'], env, json.io), 2)
			assert.equal(json.output.join(''), JSON.stringify(payload) + '\n')
		},
	)
})

test('Timeout 退出 5', async () => {
	const payload = { ok: false, stdout: '', result: null, error: { code: 'Timeout', message: 'timeout', trace: '' }, durationMs: 1 }
	await withControl(
		(_request, response) => {
			response.writeHead(200, { 'content-type': 'application/json' })
			response.end(JSON.stringify(payload))
		},
		async (home, env, codefile) => {
			assert.equal(await main(['run', codefile], env, fakeIo().io), 5)
		},
	)
})

test('501 退出 4，并提示 Android 14+；--json 输出控制面错误', async () => {
	const payload = { code: 'Unsupported', message: '需要 Android 14 及以上' }
	await withControl(
		(_request, response) => {
			response.writeHead(501, { 'content-type': 'application/json' })
			response.end(JSON.stringify(payload))
		},
		async (home, env, codefile) => {
			await assert.rejects(
				main(['run', codefile], env, fakeIo().io),
				(error) => error instanceof CliError && error.exitCode === 4 && /Android 14/.test(error.message),
			)
			const json = fakeIo()
			assert.equal(await main(['run', codefile, '--json'], env, json.io), 4)
			assert.equal(json.output.join(''), JSON.stringify(payload) + '\n')
		},
	)
})

test('超过 1MB 用法错误', async () => {
	const home = mkdtempSync(join(tmpdir(), 'beanshell-cli-'))
	try {
		const file = join(home, 'big.bsh')
		writeFileSync(file, Buffer.alloc(1_048_577, 0x61))
		await assert.rejects(
			main(['run', file], { HOME: home }, fakeIo().io),
			(error) => error instanceof CliError && error.exitCode === 1,
		)
	} finally {
		rmSync(home, { recursive: true, force: true })
	}
})

test('renderText 无 result 时只输出 stdout', () => {
	assert.equal(renderText({ ok: true, stdout: 'a\n', result: null, error: null }), 'a\n')
	assert.equal(renderText({ ok: true, stdout: '', result: 'x', error: null }), 'result: x\n')
})