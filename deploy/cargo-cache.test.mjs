import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs'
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

test('锁被占用时等待，释放后立刻拿到', async () => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-lock-'))
	const lockDir = join(root, 'build.lock')
	const release = acquireBuildLock(lockDir, { label: 'first' })
	try {
		assert.ok(existsSync(join(lockDir, 'owner.json')))
		const child = spawn(
			process.execPath,
			[
				'--input-type=module',
				'-e',
				`import { acquireBuildLock } from ${JSON.stringify(moduleUrl)}
const release = acquireBuildLock(process.argv[1])
release()
process.stdout.write('RESULT:acquired')`,
				lockDir,
			],
			{ stdio: ['ignore', 'pipe', 'pipe'] },
		)
		let stdout = ''
		child.stdout.on('data', (chunk) => {
			stdout += chunk
		})
		await new Promise((resolve) => setTimeout(resolve, 300))
		assert.ok(!stdout.includes('RESULT:'), '锁被占用时子进程必须还在等')
		release()
		await new Promise((resolve, reject) => {
			child.once('error', reject)
			child.once('exit', (code) => (code === 0 ? resolve() : reject(new Error('child exit ' + code))))
		})
		assert.ok(stdout.includes('RESULT:acquired'))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})

test('崩溃留下的旧锁超过时限后可以接管', () => {
	const root = mkdtempSync(join(tmpdir(), 'cargo-lock-'))
	const lockDir = join(root, 'build.lock')
	try {
		mkdirSync(lockDir)
		const old = new Date(Date.now() - 2 * 60 * 60 * 1000)
		utimesSync(lockDir, old, old)
		const release = acquireBuildLock(lockDir, { staleMs: 60 * 60 * 1000 })
		release()
		assert.ok(!existsSync(lockDir))
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
