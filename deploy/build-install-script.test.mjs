import assert from "node:assert/strict";
import test from "node:test";
import { assertErrorCodes } from "./build-install-script.mjs";

const codes = new Set(["docker.missing", "docker.compose_missing", "internal.crashed"]);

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
