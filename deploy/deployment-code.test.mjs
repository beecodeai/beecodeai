import assert from "node:assert/strict";
import test from "node:test";
import { parseDeploymentArg } from "./deployment-code.mjs";

test("requires --deployment", () => {
	assert.throws(() => parseDeploymentArg([]), /缺少 --deployment/);
	assert.throws(() => parseDeploymentArg(["--deployment"]), /缺少 --deployment/);
	assert.throws(() => parseDeploymentArg(["--deployment", "--output"]), /缺少 --deployment/);
});

test("normalizes a valid code", () => {
	assert.equal(parseDeploymentArg(["--deployment", "v7"]), "v7");
	assert.equal(parseDeploymentArg(["--deployment", " V7-Test1 "]), "v7-test1");
	assert.equal(parseDeploymentArg(["--output", "x", "--deployment", "acceptance"]), "acceptance");
});

test("rejects invalid codes and the local runtime identity", () => {
	assert.throws(() => parseDeploymentArg(["--deployment", "Bad Name"]), /非法部署代号/);
	assert.throws(() => parseDeploymentArg(["--deployment", "-leading"]), /非法部署代号/);
	assert.throws(() => parseDeploymentArg(["--deployment", "dev"]), /本地运行时身份/);
});

test("acceptance is a normal deployment code", () => {
	// 验收环境用它做部署代号；只有 dev 是本地运行时身份。
	assert.equal(parseDeploymentArg(["--deployment", "acceptance"]), "acceptance");
	assert.equal(parseDeploymentArg(["--deployment", "t44696"]), "t44696");
});
