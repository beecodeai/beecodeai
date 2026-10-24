#!/usr/bin/env node
/**
 * 发布公开镜像到 TCR 个人版（腾讯云）。
 *
 * 前置：deploy/build-all.mjs 已产出 dist/，deploy/release.mjs 已产出企业包
 * （复用其中已验证的 server-artifacts/<buildId>/）。
 *
 * 流程：
 *   1. 把 5 个上游镜像（postgres/meilisearch/gitea/gitea-act_runner/node）以 manifest list
 *      形式从 Docker Hub 复制到 TCR（imagetools create，跨仓库拷贝 blob）；
 *   2. 用 --target server-with-artifacts 构建 amd64 + arm64 的公开 Server 镜像并 push <buildId>；
 *   3. 匿名（空 DOCKER_CONFIG）拉取 6 个镜像，校验 digest 与推送一致、双架构子清单存在；
 *   4. 通过后才把 <buildId> 提升为 latest。
 *
 * 凭据只从环境变量读：TCR_USERNAME / TCR_PASSWORD（不回显、不落盘）。
 * 用法：TCR_USERNAME=... TCR_PASSWORD=... node deploy/publish-images.mjs [--build-id <id>]
 */
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const root = fileURLToPath(new URL("..", import.meta.url));
const registry = process.env.TCR_REGISTRY || "ccr.ccs.tencentyun.com";
const namespace = process.env.TCR_NAMESPACE || "beecodeai";
const serverRepo = `${registry}/${namespace}/beecodeai-server`;
export const upstream = [
	{ name: "postgres", tag: "17.11-bookworm", source: "docker.io/library/postgres:17.11-bookworm" },
	{ name: "meilisearch", tag: "v1.53.1", source: "docker.io/getmeili/meilisearch:v1.53.1" },
	{ name: "gitea", tag: "1.27.3", source: "docker.io/gitea/gitea:1.27.3" },
	{ name: "gitea-act-runner", tag: "0.6.1", source: "docker.io/gitea/act_runner:0.6.1" },
	{ name: "node", tag: "24-bookworm-slim", source: "docker.io/library/node:24-bookworm-slim" },
];

function run(cmd, args, options = {}) {
	const result = spawnSync(cmd, args, {
		cwd: root,
		stdio: options.input ? ["pipe", "inherit", "inherit"] : "inherit",
		input: options.input,
	});
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed (exit ${result.status})`);
}

function capture(cmd, args) {
	const result = spawnSync(cmd, args, { cwd: root, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0) throw new Error(`${cmd} ${args.join(" ")} failed: ${result.stderr || result.stdout}`);
	return result.stdout.trim();
}

export function parseArgs(argv) {
	let buildId = "";
	let arm64Ref = "";
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--build-id") buildId = argv[++i] ?? "";
		else if (argv[i] === "--arm64-ref") arm64Ref = argv[++i] ?? "";
		else throw new Error(`unknown argument: ${argv[i]}`);
	}
	if (!buildId) buildId = JSON.parse(readFileSync(join(root, "dist/build-info.json"), "utf8")).buildId;
	if (!/^\d{14}-[0-9a-f]{12}$/.test(buildId)) throw new Error(`invalid build id: ${buildId}`);
	return { buildId, arm64Ref };
}

function manifestDigest(ref) {
	return capture("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{.Manifest.Digest}}"]);
}

function platformsOf(ref) {
	const raw = JSON.parse(capture("docker", ["buildx", "imagetools", "inspect", ref, "--raw"]));
	const list = raw.manifests ?? [];
	return list.filter((entry) => entry.platform).map((entry) => `${entry.platform.os}/${entry.platform.architecture}`);
}

function anonymousPull(ref, platform) {
	const configDir = mkdtempSync(join(tmpdir(), "tcr-anon-"));
	try {
		const args = ["--config", configDir, "pull", "--platform", platform, ref];
		run("docker", args);
	} finally {
		rmSync(configDir, { recursive: true, force: true });
	}
}

function localDigest(ref) {
	return capture("docker", ["image", "inspect", "--format", "{{index .RepoDigests 0}}", ref]).split("@")[1];
}

async function main() {
	const { buildId, arm64Ref } = parseArgs(process.argv.slice(2));
	const username = process.env.TCR_USERNAME;
	const password = process.env.TCR_PASSWORD;
	if (!username || !password) throw new Error("TCR_USERNAME / TCR_PASSWORD are required");
	// 登录只写临时 DOCKER_CONFIG，不碰 ~/.docker/config.json，也不覆盖机器上已有的 registry 登录。
	const authDir = mkdtempSync(join(tmpdir(), "tcr-auth-"));
	process.env.DOCKER_CONFIG = authDir;
	try {
		await publish(buildId, username, password, arm64Ref);
	} finally {
		rmSync(authDir, { recursive: true, force: true });
	}
}

async function publish(buildId, username, password, arm64Ref) {
	const bundleArtifacts = join(root, "dist", "enterprise", `beecodeai-enterprise-${buildId}`, "server-artifacts", buildId);
	if (!existsSync(join(bundleArtifacts, "metadata.json"))) {
		throw new Error(`missing ${bundleArtifacts}/metadata.json; run deploy/build-all.mjs and deploy/release.mjs first`);
	}
	const metadata = JSON.parse(readFileSync(join(bundleArtifacts, "metadata.json"), "utf8"));
	if (metadata.buildId !== buildId) throw new Error("server-artifacts metadata buildId mismatch");

	console.log(`publish build ${buildId}`);
	run("docker", ["login", registry, "--username", username, "--password-stdin"], { input: `${password}\n` });

	for (const image of upstream) {
		const target = `${registry}/${namespace}/${image.name}:${image.tag}`;
		console.log(`mirror ${image.source} -> ${target}`);
		run("docker", ["buildx", "imagetools", "create", "--tag", target, image.source]);
	}

	const serverRef = `${serverRepo}:${buildId}`;
	const staged = join(root, "server-artifacts");
	const buildCommon = [
		"--target", "server-with-artifacts",
		"--build-arg", `BEECODEAI_BUILD_ID=${buildId}`,
		"-f", "server/Dockerfile",
	];
	try {
		cpSync(bundleArtifacts, join(staged, buildId), { recursive: true });
		if (arm64Ref) {
			// qemu 构建 arm64 可能卡死时的分平台路径：本机只构建 amd64，arm64 由原生 arm64 机器构建并推送。
			const amd64Ref = `${serverRepo}:${buildId}-amd64`;
			manifestDigest(arm64Ref);
			console.log(`build+push ${amd64Ref} (linux/amd64); arm64 from ${arm64Ref}`);
			run("docker", ["buildx", "build", "--platform", "linux/amd64", ...buildCommon, "-t", amd64Ref, "--push", "."]);
			run("docker", ["buildx", "imagetools", "create", "--tag", serverRef, "--tag", `${serverRepo}:latest`, amd64Ref, arm64Ref]);
		} else {
			console.log(`build+push ${serverRef} (linux/amd64, linux/arm64)`);
			run("docker", ["buildx", "build", "--platform", "linux/amd64,linux/arm64", ...buildCommon, "-t", serverRef, "--push", "."]);
		}
	} finally {
		rmSync(staged, { recursive: true, force: true });
	}

	const refs = [serverRef, ...upstream.map((image) => `${registry}/${namespace}/${image.name}:${image.tag}`)];
	for (const ref of refs) {
		const expected = manifestDigest(ref);
		const available = platformsOf(ref);
		for (const arch of ["linux/amd64", "linux/arm64"]) {
			if (!available.includes(arch)) throw new Error(`${ref} missing platform ${arch}: ${available.join(",")}`);
		}
		anonymousPull(ref, "linux/amd64");
		if (localDigest(ref) !== expected) throw new Error(`${ref} anonymous digest mismatch`);
		if (ref === serverRef) anonymousPull(ref, "linux/arm64");
		console.log(`ok ${ref} ${expected} [${available.join(",")}]`);
	}

	if (!arm64Ref) {
		console.log("promote latest");
		run("docker", ["buildx", "imagetools", "create", "--tag", `${serverRepo}:latest`, serverRef]);
	}
	const latest = manifestDigest(`${serverRepo}:latest`);
	if (latest !== manifestDigest(serverRef)) throw new Error("latest digest mismatch");
	anonymousPull(`${serverRepo}:latest`, "linux/amd64");
	if (localDigest(`${serverRepo}:latest`) !== latest) throw new Error("latest anonymous digest mismatch");
	console.log(`done: ${serverRepo}:latest -> ${latest}`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
