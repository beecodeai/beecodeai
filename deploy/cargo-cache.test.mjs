import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
	BUILD_CACHE_ROOT,
	DESKTOP_RUST_SOURCES,
	hostTargetDir,
	refreshCargoSourceMtimes,
	windowsCaches,
} from './cargo-cache.mjs'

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
