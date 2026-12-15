import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { parseBuildArgs } from "./build-args.mjs";
import { DAEMON_TARGETS, DESKTOP_PLATFORMS, SERVER_ARCHES } from "./build-products.mjs";

const repoRoot = join(import.meta.dirname, "..");
const command = "node deploy/build-all.mjs";
const usage = "用法：node deploy/build-all.mjs [参数]";

function parse(argv, options = { deployment: { type: "string", default: "prod" } }) {
	return parseBuildArgs({ argv, command, usage, options });
}

function runEntry(entry, args) {
	return spawnSync(process.execPath, [join(import.meta.dirname, entry), ...args], {
		cwd: repoRoot,
		encoding: "utf8",
	});
}

function readBuildInfo() {
	const path = join(repoRoot, "dist", "build-info.json");
	return existsSync(path) ? readFileSync(path, "utf8") : null;
}

test("缺省值、--name=value 与布尔参数", () => {
	assert.equal(parse([]).deployment, "prod");
	assert.equal(parse(["--deployment=qa"]).deployment, "qa");
	assert.equal(
		parse(["--allow-dirty"], { "allow-dirty": { type: "boolean" } })["allow-dirty"],
		true,
	);
});

test("未知参数、缺少取值、多余的位置参数都直接失败", () => {
	assert.throws(
		() => parse(["--deploymnet", "qa"]),
		/参数错误：Unknown option '--deploymnet'[\s\S]*--help 查看用法/,
	);
	assert.throws(() => parse(["--deployment"]), /参数错误：[\s\S]*--help 查看用法/);
	assert.throws(() => parse(["qa"]), /参数错误：[\s\S]*--help 查看用法/);
});

const entries = [
	{ file: "build-all.mjs", text: [/缺省 prod/, /签名/, /--with-app-server/] },
	{ file: "build-app.mjs", text: [/签名/, /--allow-dirty/] },
	{ file: "build-desktop.mjs", text: [/--platform/] },
	{ file: "build-server.mjs", text: [/不含 \/dl/] },
	{ file: "build-app-server.mjs", text: [/--artifacts/, /--without-artifacts/] },
	{ file: "build-daemon.mjs", text: [/--target/] },
];

test("六个构建入口的 --help 只打印用法、退出 0、不触发构建", () => {
	const buildInfoBefore = readBuildInfo();
	for (const entry of entries) {
		const result = runEntry(entry.file, ["--help"]);
		assert.equal(result.status, 0, `${entry.file}: ${result.stderr}`);
		assert.match(result.stdout, /用法：/);
		assert.match(result.stdout, /-h, --help/);
		// 帮助不应跑到构建日志（build-all 的这条日志出现在任何构建动作之前）。
		assert.ok(!/^Server 镜像架构: /m.test(result.stdout), `${entry.file} 不应打印构建日志`);
		for (const pattern of entry.text) assert.match(result.stdout, pattern, entry.file);
	}
	// 帮助不应清理构建目录或写入 buildId：build-server 曾经在 --help 时直接开始构建。
	assert.equal(readBuildInfo(), buildInfoBefore, "帮助不应写入 dist/build-info.json");
});

test("帮助优先于其它参数，-h 等价于 --help", () => {
	const withUnknown = runEntry("build-all.mjs", ["--deploymnet", "qa", "--help"]);
	assert.equal(withUnknown.status, 0, withUnknown.stderr);
	assert.match(withUnknown.stdout, /用法：/);

	const short = runEntry("build-all.mjs", ["-h"]);
	assert.equal(short.status, 0, short.stderr);
	assert.match(short.stdout, /用法：/);
});

test("拼错参数直接报错，不跑签名预检", () => {
	const result = runEntry("build-all.mjs", ["--deploymnet", "qa"]);
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /参数错误：Unknown option '--deploymnet'/);
	assert.match(result.stderr, /运行 node deploy\/build-all\.mjs --help 查看用法/);
	assert.ok(!result.stderr.includes("BEECODEAI_ANDROID_KEYSTORE"));
});

test("帮助里列出所有可选架构、桌面平台与 daemon target", () => {
	const all = runEntry("build-all.mjs", ["--help"]).stdout;
	for (const arch of SERVER_ARCHES) assert.ok(all.includes(arch), arch);

	const desktop = runEntry("build-desktop.mjs", ["--help"]).stdout;
	for (const platform of DESKTOP_PLATFORMS) assert.ok(desktop.includes(platform), platform);

	const daemon = runEntry("build-daemon.mjs", ["--help"]).stdout;
	for (const target of Object.keys(DAEMON_TARGETS)) assert.ok(daemon.includes(target), target);
});
