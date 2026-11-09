import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
	androidVersionCode,
	appendAppServerArtifact,
	commitStagedArtifacts,
	DESKTOP_PLATFORMS,
	SERVER_ARCHES,
	parseDesktopPlatform,
	parseServerArch,
	stageArtifactSource,
} from "./build-products.mjs";

// --server-arch 的默认值必须等于改动前的固定行为，否则现有构建会被悄悄改变。
test("缺省等于改动前的双架构", () => {
	assert.deepEqual(parseServerArch(undefined), ["amd64", "arm64"]);
	assert.deepEqual(parseServerArch("all"), ["amd64", "arm64"]);
});

test("单架构", () => {
	assert.deepEqual(parseServerArch("amd64"), ["amd64"]);
	assert.deepEqual(parseServerArch("arm64"), ["arm64"]);
});

test("逗号组合按 SERVER_ARCHES 归一顺序", () => {
	assert.deepEqual(parseServerArch("arm64,amd64"), ["amd64", "arm64"]);
	assert.deepEqual(parseServerArch("amd64,arm64"), ["amd64", "arm64"]);
});

test("重复架构去重", () => {
	assert.deepEqual(parseServerArch("amd64,amd64"), ["amd64"]);
});

test("容忍空白", () => {
	assert.deepEqual(parseServerArch(" amd64 , arm64 "), ["amd64", "arm64"]);
});

test("all 不能与具体架构同时指定", () => {
	assert.throws(() => parseServerArch("all,amd64"), /all 不能与具体架构同时指定/);
});

test("未知架构明确失败并列出可选值", () => {
	assert.throws(() => parseServerArch("x86"), /不支持的 Server 架构：x86；可选 all、amd64、arm64/);
});

test("空值明确失败", () => {
	assert.throws(() => parseServerArch(""), /--server-arch 需要一个值/);
	assert.throws(() => parseServerArch(" , "), /--server-arch 需要一个值/);
});

test("SERVER_ARCHES 顺序固定且不可变", () => {
	assert.deepEqual([...SERVER_ARCHES], ["amd64", "arm64"]);
	assert.ok(Object.isFrozen(SERVER_ARCHES));
});

// 缺省必须是改动前的 Windows，新增 macOS 不能改变现有入口的行为。
test("桌面平台缺省 windows-x64", () => {
	assert.equal(parseDesktopPlatform(undefined), "windows-x64");
	assert.equal(parseDesktopPlatform("windows-x64"), "windows-x64");
	assert.equal(parseDesktopPlatform("macos-arm64"), "macos-arm64");
});

test("未知桌面平台明确失败并列出可选值", () => {
	assert.throws(() => parseDesktopPlatform("macos-x64"), /不支持的桌面平台：macos-x64；可选 windows-x64、macos-arm64/);
});

test("DESKTOP_PLATFORMS 顺序固定且不可变", () => {
	assert.deepEqual([...DESKTOP_PLATFORMS], ["windows-x64", "macos-arm64"]);
	assert.ok(Object.isFrozen(DESKTOP_PLATFORMS));
});

// 两阶段 metadata：主机版 APK 产出后补一条 app-server；重复调用不能出现两条。
test("appendAppServerArtifact 追加一条 app-server 且可重复调用", () => {
	const buildDir = mkdtempSync(join(tmpdir(), "build-products-"));
	const buildId = "20261104095651-335490122e27";
	const artifacts = join(buildDir, "server-artifacts", buildId);
	mkdirSync(artifacts, { recursive: true });
	const files = Array.from({ length: 13 }, (_, index) => ({
		file: `f${index}.bin`,
		kind: "daemon",
		platform: "linux",
		arch: "x64",
		format: "raw",
		sha256: "aa",
		size: 1,
	}));
	writeFileSync(
		join(artifacts, "metadata.json"),
		JSON.stringify({ schemaVersion: 2, buildId, gitSha: "x", createdAt: 1, files }, null, 2),
	);
	const apk = join(buildDir, "beecodeai-app-android-server.apk");
	const body = Buffer.from("apk-bytes");
	writeFileSync(apk, body);

	appendAppServerArtifact({ buildDir, buildId }, apk);
	appendAppServerArtifact({ buildDir, buildId }, apk);

	const metadata = JSON.parse(readFileSync(join(artifacts, "metadata.json"), "utf8"));
	const appServer = metadata.files.filter((entry) => entry.kind === "app-server");
	assert.equal(metadata.files.length, 14);
	assert.equal(appServer.length, 1);
	assert.equal(appServer[0].file, "beecodeai-app-android-server.apk");
	assert.equal(appServer[0].sha256, createHash("sha256").update(body).digest("hex"));
	assert.equal(appServer[0].size, body.length);
	rmSync(buildDir, { recursive: true, force: true });
});

// reviewer 指出的 blocking：--artifacts 指向 build/ 内时，源目录会被 prepareBuild 清掉。
test("stageArtifactSource 先把 build/ 内的源目录挪走，清目录后还能放回", () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "stage-"));
	const buildId = "20261104095651-335490122e27";
	const source = join(repoRoot, "build", "server-artifacts", buildId);
	mkdirSync(source, { recursive: true });
	writeFileSync(join(source, "metadata.json"), "{}");
	writeFileSync(join(source, "keep.bin"), "x");

	const staged = stageArtifactSource(source, { repoRoot, buildId });
	assert.equal(existsSync(source), false, "源目录应该已被挪走");
	assert.equal(existsSync(join(staged, "keep.bin")), true);

	// 模拟 prepareBuild 清空 build/
	rmSync(join(repoRoot, "build"), { recursive: true, force: true });
	const target = join(repoRoot, "build", "server-artifacts", buildId);
	commitStagedArtifacts(staged, target);
	assert.equal(existsSync(join(target, "keep.bin")), true);
	assert.equal(existsSync(staged), false);
	rmSync(repoRoot, { recursive: true, force: true });
});

test("stageArtifactSource 对 build/ 外的源目录只复制、不删除原目录", () => {
	const repoRoot = mkdtempSync(join(tmpdir(), "stage-out-"));
	const buildId = "20261104095651-335490122e27";
	const source = join(repoRoot, "elsewhere", buildId);
	mkdirSync(source, { recursive: true });
	writeFileSync(join(source, "keep.bin"), "x");

	const staged = stageArtifactSource(source, { repoRoot, buildId });
	assert.equal(existsSync(join(source, "keep.bin")), true, "源目录必须保留");
	assert.equal(existsSync(join(staged, "keep.bin")), true);
	rmSync(repoRoot, { recursive: true, force: true });
});

// versionCode 必须单调递增：Android 靠它判断「升级还是回退」，派生错了新包就装不上去。
test("versionCode 由 buildId 的时间戳派生", () => {
	assert.equal(androidVersionCode("20261108141005-d919b2a3735c"), 29902450);
});

test("versionCode 跨年也递增 1", () => {
	const endOfYear = androidVersionCode("20261231235959-0123456789ab");
	const newYear = androidVersionCode("20270101000000-0123456789ab");
	assert.equal(newYear - endOfYear, 1);
});

test("versionCode 对非法 buildId 明确失败", () => {
	assert.throws(() => androidVersionCode("dev"), /无法解析/);
	assert.throws(() => androidVersionCode("20261301000000-0123456789ab"), /无法解析/);
	assert.throws(() => androidVersionCode("20261108141005-xyz"), /无法解析/);
});

test("versionCode 落在 Android 允许范围内", () => {
	const versionCode = androidVersionCode("20261108141005-d919b2a3735c");
	assert.ok(versionCode > 0 && versionCode <= 2147483647);
});

