import assert from "node:assert/strict";
import test from "node:test";
import { ensurePublicRepo, ensurePublicRepos } from "./tcr-repos.mjs";

const REPO = "beecodeai/gitea-runner";
const MISSING = {
	status: 255,
	stdout: "",
	stderr: "[TencentCloudSDKException] code:ResourceNotFound.ErrNoRepo message:" + REPO + " is not exist!",
};
const OK = { status: 0, stdout: JSON.stringify({ RequestId: "request-id" }), stderr: "" };

function repoInfo(isPublic) {
	return {
		status: 0,
		stdout: JSON.stringify({ Data: { RepoName: REPO, Public: isPublic ? 1 : 0 } }),
		stderr: "",
	};
}

/** 按 action 返回预置响应，并记录每次调用的完整参数。 */
function fakeTccli(responses) {
	const calls = [];
	const spawn = (cmd, args) => {
		calls.push([cmd, ...args].join(" "));
		const response = responses[args[1]];
		if (!response) throw new Error("unexpected tccli action: " + args[1]);
		return response;
	};
	return { calls, spawn };
}

test("仓库不存在时建成公有", () => {
	const { calls, spawn } = fakeTccli({
		DescribeRepositoryPersonal: MISSING,
		CreateRepositoryPersonal: OK,
	});
	assert.equal(ensurePublicRepo(REPO, { spawn }), "created public");
	assert.deepEqual(calls, [
		"tccli tcr DescribeRepositoryPersonal --RepoName " + REPO,
		"tccli tcr CreateRepositoryPersonal --RepoName " + REPO + " --Public 1",
	]);
});

test("已公有的仓库不写入", () => {
	const { calls, spawn } = fakeTccli({ DescribeRepositoryPersonal: repoInfo(true) });
	assert.equal(ensurePublicRepo(REPO, { spawn }), "already public");
	assert.equal(calls.length, 1);
});

test("已私有的仓库只报错，不改可见性", () => {
	const { calls, spawn } = fakeTccli({ DescribeRepositoryPersonal: repoInfo(false) });
	assert.throws(
		() => ensurePublicRepo(REPO, { spawn }),
		new RegExp("repo " + REPO + " is private; refusing to change visibility automatically"),
	);
	assert.deepEqual(calls, ["tccli tcr DescribeRepositoryPersonal --RepoName " + REPO]);
});

test("私有仓库提示的命令带上发布环境的 profile", () => {
	const withProfile = fakeTccli({ DescribeRepositoryPersonal: repoInfo(false) });
	assert.throws(
		() => ensurePublicRepo(REPO, { spawn: withProfile.spawn, profile: "release" }),
		(error) => /--Public 1 --profile release\)$/.test(error.message),
	);

	const withoutProfile = fakeTccli({ DescribeRepositoryPersonal: repoInfo(false) });
	assert.throws(
		() => ensurePublicRepo(REPO, { spawn: withoutProfile.spawn, profile: "" }),
		(error) => /--Public 1\)$/.test(error.message) && !error.message.includes("--profile"),
	);
});

test("其它 API 错误原样抛出并带错误码", () => {
	const { spawn } = fakeTccli({
		DescribeRepositoryPersonal: {
			status: 255,
			stdout: "",
			stderr: "[TencentCloudSDKException] code:InvalidParameter.ErrNSMisMatch message:Namespace not match",
		},
	});
	assert.throws(
		() => ensurePublicRepo(REPO, { spawn }),
		(error) => error.code === "InvalidParameter.ErrNSMisMatch" && /DescribeRepositoryPersonal/.test(error.message),
	);
});

test("找不到 tccli 时给出明确提示", () => {
	const spawn = () => ({ error: new Error("spawnSync tccli ENOENT"), status: null });
	assert.throws(() => ensurePublicRepo(REPO, { spawn }), /tccli is required to ensure TCR repositories are public/);
});

test("输出不是 JSON 时报错", () => {
	const { spawn } = fakeTccli({ DescribeRepositoryPersonal: { status: 0, stdout: "not json", stderr: "" } });
	assert.throws(() => ensurePublicRepo(REPO, { spawn }), /unexpected tccli output/);
});

test("只在指定了 profile 时追加 --profile", () => {
	const withProfile = fakeTccli({ DescribeRepositoryPersonal: repoInfo(true) });
	ensurePublicRepo(REPO, { spawn: withProfile.spawn, profile: "release" });
	assert.equal(withProfile.calls[0], "tccli tcr DescribeRepositoryPersonal --RepoName " + REPO + " --profile release");

	const withoutProfile = fakeTccli({ DescribeRepositoryPersonal: repoInfo(true) });
	ensurePublicRepo(REPO, { spawn: withoutProfile.spawn, profile: "" });
	assert.equal(withoutProfile.calls[0], "tccli tcr DescribeRepositoryPersonal --RepoName " + REPO);
});

test("逐仓库返回处理结果", () => {
	const { spawn } = fakeTccli({ DescribeRepositoryPersonal: repoInfo(true) });
	assert.deepEqual(ensurePublicRepos(["beecodeai/server", "beecodeai/postgres"], { spawn }), [
		{ repo: "beecodeai/server", action: "already public" },
		{ repo: "beecodeai/postgres", action: "already public" },
	]);
});
