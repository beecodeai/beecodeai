import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const script = join(
	dirname(fileURLToPath(import.meta.url)),
	'android-runtime/skills/android-device-control/scripts/adb-device.sh',
)

function sessionContext(agentId = 75, taskId = 45355) {
	return Buffer.from(JSON.stringify({ agentId, taskId })).toString('base64url')
}

/** 假 adb 只回显参数；假 screen 回固定状态。返回 run() 供逐条断言。 */
function sandbox(screenBody) {
	const root = mkdtempSync(join(tmpdir(), 'adb-device-'))
	mkdirSync(join(root, 'home/.beecodeai'), { recursive: true })
	mkdirSync(join(root, 'bin'), { recursive: true })
	writeFileSync(join(root, 'home/.beecodeai/adb-target'), 'fake-serial\n')
	writeFileSync(join(root, 'bin/adb'), '#!/bin/sh\necho "ADB $*"\nexit 0\n')
	writeFileSync(join(root, 'bin/screen'), '#!/bin/sh\ncat <<\'EOF\'\n' + screenBody + '\nEOF\n')
	chmodSync(join(root, 'bin/adb'), 0o755)
	chmodSync(join(root, 'bin/screen'), 0o755)
	const run = (args, env = {}) =>
		new Promise((resolve) => {
			execFile(
				'sh',
				[script, ...args],
				{
					env: {
						PATH: join(root, 'bin') + ':' + process.env.PATH,
						HOME: join(root, 'home'),
						BEECODEAI_SESSION_CONTEXT: sessionContext(),
						...env,
					},
				},
				(error, stdout, stderr) => {
					resolve({ code: error?.code ?? 0, stdout, stderr })
				},
			)
		})
	return { root, run, cleanup: () => rmSync(root, { recursive: true, force: true }) }
}

const OPEN = '{"displayId":5,"holder":"agent-75/task-45355","workDir":"/data/local/tmp/x"}'

test('写命令注入虚拟屏 displayId', async () => {
	const box = sandbox(OPEN)
	try {
		const tap = await box.run(['shell', 'input', 'tap', '10', '20'])
		assert.equal(tap.code, 0)
		assert.match(tap.stdout, /shell input -d 5 tap 10 20/)
		const am = await box.run(['shell', 'am', 'start', '-n', 'pkg/.Act'])
		assert.match(am.stdout, /shell am start --display 5 -n pkg\/\.Act/)
		const cap = await box.run(['shell', 'screencap', '-p', '/sdcard/a.png'])
		assert.match(cap.stdout, /shell screencap -d 5 -p/)
		const other = await box.run(['shell', 'pm', 'list', 'packages'])
		assert.match(other.stdout, /shell pm list packages/)
		assert.doesNotMatch(other.stdout, /-d 5/)
	} finally {
		box.cleanup()
	}
})

test('没有虚拟屏时写命令退出 8，不落到物理屏', async () => {
	const box = sandbox('{"displayId":null,"holder":null,"workDir":"/x"}')
	try {
		const out = await box.run(['shell', 'input', 'tap', '1', '2'])
		assert.equal(out.code, 8)
		assert.match(out.stderr, /先运行 screen acquire/)
		assert.equal(out.stdout, '')
	} finally {
		box.cleanup()
	}
})

test('屏幕被别的会话占用时退出 2', async () => {
	const box = sandbox('{"displayId":5,"holder":"agent-2/task-9","workDir":"/x"}')
	try {
		const out = await box.run(['shell', 'input', 'tap', '1', '2'])
		assert.equal(out.code, 2)
		assert.match(out.stderr, /agent-2\/task-9/)
		assert.equal(out.stdout, '')
	} finally {
		box.cleanup()
	}
})

test('--physical 跳过虚拟屏，直接操作物理屏', async () => {
	const box = sandbox('{"displayId":5,"holder":"agent-2/task-9","workDir":"/x"}')
	try {
		const out = await box.run(['--physical', 'shell', 'input', 'tap', '1', '2'])
		assert.equal(out.code, 0)
		assert.match(out.stdout, /shell input tap 1 2/)
		assert.doesNotMatch(out.stdout, /-d 5/)
	} finally {
		box.cleanup()
	}
})
