import assert from "node:assert/strict";
import test from "node:test";
import { parseDeploymentCode } from "./deployment-code.mjs";

test("代号不能为空", () => {
	assert.throws(() => parseDeploymentCode(undefined), /缺少 --deployment/);
	assert.throws(() => parseDeploymentCode(""), /缺少 --deployment/);
	assert.throws(() => parseDeploymentCode("   "), /缺少 --deployment/);
});

test("归一化合法代号", () => {
	assert.equal(parseDeploymentCode("v7"), "v7");
	assert.equal(parseDeploymentCode(" V7-Test1 "), "v7-test1");
	assert.equal(parseDeploymentCode("acceptance"), "acceptance");
});

test("拒绝非法代号与本地运行时身份", () => {
	assert.throws(() => parseDeploymentCode("Bad Name"), /非法部署代号/);
	assert.throws(() => parseDeploymentCode("-leading"), /非法部署代号/);
	assert.throws(() => parseDeploymentCode("dev"), /本地运行时身份/);
});

test("acceptance 是普通代号", () => {
	// 验收环境用它做部署代号；只有 dev 是本地运行时身份。
	assert.equal(parseDeploymentCode("acceptance"), "acceptance");
	assert.equal(parseDeploymentCode("t44696"), "t44696");
});
