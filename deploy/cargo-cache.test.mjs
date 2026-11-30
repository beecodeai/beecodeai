import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	acquireBuildLock,
	BUILD_CACHE_ROOT,
	DESKTOP_RUST_SOURCES,
	hostTargetDir,
	refreshCargoSourceMtimes,
	windowsCaches,
} from './cargo-cache.mjs'

const moduleUrl = new URL('./cargo-cache.mjs', import.meta.url).href

test('缓存目录固定在宿主机 ~/.cache/beecodeai 下', () => {
	assert.equal(BUILD_CACHE_ROOT, join(homedir(), '.cache/beecodeai'))
	const windows = windowsCaches('/cache')
	assert.equal(windows.base, '/cache/desktop-windows')
	assert.equal(windows.registry, '/cache/desktop-windows/cargo-registry')
	assert.equal(windows.xwin, '/cache/desktop-windows/cargo-xwin')
	assert.equal(windows.target, '/cache/desktop-windows/cargo-target')
	assert.equal(hostTargetDir('/cache'), '/cache/desktop-hosts/target')
})

test('刷新 mtime 覆盖嵌套文件与本仓库的 path 依赖', () => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-cache-'))
	try {
		for (const relative of DESKTOP_RUST_SOURCES) {
			mkdirSync(join(root, relative), { recursive: true })
		}
		const main = join(root, 'daemon/desktop/src-tauri/src/main.rs')
		const protocol = join(root, 'daemon/desktop/protocol/src/lib.rs')
		writeFileSync(main, 'fn main() {}')
		writeFileSync(protocol, 'pub fn f() {}')
		const now = new Date('2026-01-02T03:04:05.000Z')
		assert.equal(refreshCargoSourceMtimes(root, now), 2)
		assert.equal(statSync(main).mtime.getTime(), now.getTime())
		assert.equal(statSync(protocol).mtime.getTime(), now.getTime())
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('缺少的输入路径直接跳过，不影响其它文件', () => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-cache-'))
	try {
		mkdirSync(join(root, 'daemon/desktop/src-tauri/src'), { recursive: true })
		writeFileSync(join(root, 'daemon/desktop/src-tauri/src/main.rs'), 'fn main() {}')
		assert.equal(refreshCargoSourceMtimes(root, new Date()), 1)
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('构建进程被强制停止后，共享缓存可立即复用', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-lock-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const lock = join(root, 'build.lock')
	const holder = spawn(process.execPath, ['--input-type=module', '-e', `
		import { acquireBuildLock } from ${JSON.stringify(moduleUrl)}
		acquireBuildLock(process.argv[1])
		console.log('locked')
		setInterval(() => {}, 1000)
	`, lock], { stdio: ['ignore', 'pipe', 'inherit'] })
	t.after(() => holder.kill('SIGKILL'))
	await once(holder.stdout, 'data')
	const stopped = once(holder, 'exit')
	holder.kill('SIGKILL')
	await stopped
	const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
		import { acquireBuildLock } from ${JSON.stringify(moduleUrl)}
		acquireBuildLock(process.argv[1])
	`, lock], { timeout: 2000, encoding: 'utf8' })
	assert.equal(result.status, 0, result.error?.message ?? result.stderr)
})

test('锁被占用时等待，释放后立刻拿到', async (t) => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-lock-'))
	t.after(() => rmSync(root, { recursive: true, force: true }))
	const lock = join(root, 'build.lock')
	const { release } = acquireBuildLock(lock)
	const waiter = spawn(process.execPath, ['--input-type=module', '-e', `
		import { acquireBuildLock } from ${JSON.stringify(moduleUrl)}
		acquireBuildLock(process.argv[1])
		console.log('acquired')
	`, lock], { stdio: ['ignore', 'pipe', 'inherit'] })
	const exited = once(waiter, 'exit')
	let stdout = ''
	waiter.stdout.on('data', (chunk) => { stdout += chunk })
	try {
		await once(waiter.stdout, 'data')
		assert.match(stdout, /等待/)
		assert.doesNotMatch(stdout, /acquired/)
	} finally {
		release()
	}
	assert.deepEqual(await exited, [0, null])
	assert.match(stdout, /acquired/)
})
