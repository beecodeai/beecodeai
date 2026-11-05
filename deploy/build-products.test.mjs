import assert from "node:assert/strict";
import test from "node:test";

import {
	DESKTOP_PLATFORMS,
	SERVER_ARCHES,
	parseDesktopPlatform,
	parseServerArch,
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
