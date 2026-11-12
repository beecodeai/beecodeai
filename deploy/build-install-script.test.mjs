import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { assertErrorCodes, renderInstallScript } from "./build-install-script.mjs";

const codes = new Set(["docker.missing", "docker.compose_missing", "internal.crashed"]);
const TEMPLATE = readFileSync(new URL("./installer/install-quick.sh", import.meta.url), "utf8");
const JSON_LIB = readFileSync(new URL("./installer/json.sh", import.meta.url), "utf8");
const VALUES = {
	origin: "https://install.test",
	buildId: "test-build",
	registry: "registry.test",
	postgresImage: "postgres:test",
	meilisearchImage: "meilisearch:test",
	jsonLib: JSON_LIB,
};

test("接受来自码表的码与变量形态", () => {
	const template = [
		'fail docker.missing "没有 Docker"',
		'report_failure "$code" "$msg"',
		'# fail "注释里的不算"',
	].join("\n");
	assert.doesNotThrow(() => assertErrorCodes(template, codes));
});

test("拒绝没有码的旧形态", () => {
	assert.throws(() => assertErrorCodes('fail "没有 Docker"', codes), /without error code/);
});

test("拒绝码表外的码", () => {
	assert.throws(() => assertErrorCodes('fail bogus.code "x"', codes), /unknown error code: bogus\.code/);
});

test("渲染时内联 json_get 并替换全部占位符", () => {
	const rendered = renderInstallScript(TEMPLATE, VALUES);
	assert.match(rendered, /json_get\(\) \{/);
	assert.doesNotMatch(rendered, /__INCLUDE_JSON_LIB__/);
	assert.doesNotMatch(rendered, /__[A-Z_]+__/);
	assert.match(rendered, /INSTALL_API_ORIGIN="https:\/\/install\.test"/);
	assert.equal(
		rendered.split("\n").filter((line) => line.startsWith("#!")).length,
		1,
		"渲染后只应保留主模板的一个 shebang",
	);
});

test("缺少 include 标记时渲染失败", () => {
	assert.throws(() => renderInstallScript("#!/usr/bin/env bash\n", VALUES), /include marker/);
});
