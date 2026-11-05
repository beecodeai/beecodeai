import assert from "node:assert/strict";
import test from "node:test";
import { assertInstallableDeployment, parseDeploymentArg } from "./deployment-code.mjs";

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

test("rejects invalid and reserved codes", () => {
	assert.throws(() => parseDeploymentArg(["--deployment", "Bad Name"]), /非法部署代号/);
	assert.throws(() => parseDeploymentArg(["--deployment", "-leading"]), /非法部署代号/);
	assert.throws(() => parseDeploymentArg(["--deployment", "dev"]), /保留字/);
});

test("desktop packages refuse runtime-reserved codes", () => {
	// dev/acceptance 的数据根走仓库 data/，daemon install 会拒绝：出的包装不了守护进程。
	assert.throws(() => assertInstallableDeployment("dev"), /保留字.*装不了守护进程/);
	assert.throws(() => assertInstallableDeployment("acceptance"), /保留字/);
	assert.equal(assertInstallableDeployment("t44662"), "t44662");
	assert.equal(assertInstallableDeployment("v7"), "v7");
});
