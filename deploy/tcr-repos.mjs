import { spawnSync } from "node:child_process";

/** TCR 个人版：仓库不存在时 DescribeRepositoryPersonal 返回的错误码。 */
const REPO_NOT_FOUND = "ResourceNotFound.ErrNoRepo";

/**
 * 确保 TCR 个人版仓库存在且公开，但不改已有仓库的可见性。
 *
 * 个人版新仓库默认私有：push 到不存在的仓库名时 registry 会隐式建一个私有仓库，匿名客户端
 * （一键安装器/组件安装器）随后就拉不到。发布前显式把仓库建成公有，隐式建仓就不会发生。
 *
 * 仓库已存在但为私有：里面可能是别人的或内部的镜像，自动改可见性等于把它们开出去，所以只报错，
 * 由人确权后执行报错里给出的命令。
 *
 * 走 tccli 的 tcr 个人版 OpenAPI，账号与地域沿用 tccli 当前配置（TCR_CLI_PROFILE 可指定 profile）。
 */
export function ensurePublicRepo(repo, options = {}) {
	const profile = options.profile ?? process.env.TCR_CLI_PROFILE;
	const spawn = options.spawn ?? spawnSync;
	let info;
	try {
		info = runTcr("DescribeRepositoryPersonal", ["--RepoName", repo], { profile, spawn }).Data;
	} catch (error) {
		if (error.code !== REPO_NOT_FOUND) throw error;
	}
	if (!info) {
		runTcr("CreateRepositoryPersonal", ["--RepoName", repo, "--Public", "1"], { profile, spawn });
		return "created public";
	}
	if (info.Public !== 1)
		throw new Error(
			"repo " +
				repo +
				" is private; refusing to change visibility automatically (confirm it is our mirror repo, then run: tccli tcr ModifyRepositoryAccessPersonal --RepoName " +
				repo +
				" --Public 1" +
				(profile ? " --profile " + profile : "") +
				")",
		);
	return "already public";
}

/** 逐个仓库 ensurePublicRepo，返回每次的处理结果，供发布脚本打日志。 */
export function ensurePublicRepos(repos, options = {}) {
	return repos.map((repo) => ({ repo, action: ensurePublicRepo(repo, options) }));
}

function runTcr(action, params, { profile, spawn }) {
	const args = ["tcr", action, ...params];
	if (profile) args.push("--profile", profile);
	const result = spawn("tccli", args, { encoding: "utf8" });
	if (result.error)
		throw new Error("tccli is required to ensure TCR repositories are public: " + result.error.message);
	if (result.status !== 0) {
		const text = String(result.stderr || result.stdout || "").trim();
		const error = new Error("tccli tcr " + action + " failed: " + text);
		error.code = /code:([A-Za-z0-9._]+)/.exec(text)?.[1] ?? "";
		throw error;
	}
	try {
		return JSON.parse(result.stdout);
	} catch {
		throw new Error("unexpected tccli output: " + String(result.stdout || "").trim());
	}
}
