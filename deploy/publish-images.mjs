#!/usr/bin/env node
/**
 * 发布公开镜像到 TCR：5 个依赖镜像 mirror + server 多架构 manifest。
 * 前置：deploy/build-all.mjs 已产出 build/server-artifacts/<buildId>/
 * 凭据只从环境变量读：TCR_USERNAME / TCR_PASSWORD（不回显、不落盘）。
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import {
	IMAGES,
	NAMESPACE,
	REGISTRY,
	imageSpec,
	registryImageRef,
} from "./images.mjs";
import { ensurePublicRepos } from "./tcr-repos.mjs";
import { readBunVersion } from "./tool-versions.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const bunVersion = readBunVersion(root);
export const upstream = IMAGES.filter((spec) => spec.key !== "server").map((spec) => ({
	name: spec.ref,
	tag: spec.tag,
	source: spec.source,
}));

function run(cmd, args, options = {}) {
	const result = spawnSync(cmd, args, {
		cwd: root,
		stdio: options.input ? ["pipe", "inherit", "inherit"] : "inherit",
		input: options.input,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(cmd + " " + args.join(" ") + " failed (exit " + result.status + ")");
}

function capture(cmd, args) {
	const result = spawnSync(cmd, args, { cwd: root, encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(cmd + " failed: " + String(result.stderr || result.stdout));
	return result.stdout.trim();
}

export function parseArgs(argv) {
	let buildId = "";
	let arm64Ref = "";
	for (let i = 0; i < argv.length; i++) {
		if (argv[i] === "--build-id") buildId = argv[++i] ?? "";
		else if (argv[i] === "--arm64-ref") arm64Ref = argv[++i] ?? "";
		else throw new Error("unknown argument: " + argv[i]);
	}
	if (!buildId) buildId = JSON.parse(readFileSync(join(root, "dist/build-info.json"), "utf8")).buildId;
	if (!/^\d{14}-[0-9a-f]{12}$/.test(buildId)) throw new Error("invalid build id: " + buildId);
	return { buildId, arm64Ref };
}

function manifestDigest(ref) {
	return capture("docker", ["buildx", "imagetools", "inspect", ref, "--format", "{{.Manifest.Digest}}"]);
}

function platformsOf(ref) {
	const raw = JSON.parse(capture("docker", ["buildx", "imagetools", "inspect", ref, "--raw"]));
	return (raw.manifests ?? [])
		.filter((entry) => entry.platform)
		.map((entry) => entry.platform.os + "/" + entry.platform.architecture);
}

function anonymousPull(ref, platform) {
	const configDir = mkdtempSync(join(tmpdir(), "tcr-anon-"));
	try {
		run("docker", ["--config", configDir, "pull", "--platform", platform, ref]);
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
	const authDir = mkdtempSync(join(tmpdir(), "tcr-auth-"));
	process.env.DOCKER_CONFIG = authDir;
	try {
		await publish(buildId, username, password, arm64Ref);
	} finally {
		rmSync(authDir, { recursive: true, force: true });
	}
}

async function publish(buildId, username, password, arm64Ref) {
	const artifacts = join(root, "build", "server-artifacts", buildId);
	if (!existsSync(join(artifacts, "metadata.json")))
		throw new Error("missing " + artifacts + "/metadata.json; run deploy/build-all.mjs first");
	const metadata = JSON.parse(readFileSync(join(artifacts, "metadata.json"), "utf8"));
	if (metadata.buildId !== buildId) throw new Error("server-artifacts metadata buildId mismatch");
	// 镜像是装配式：这两份宿主产物必须在 build-all 里产生过，否则 docker COPY 只会报路径不存在。
	for (const required of ["build/server-dist", "webapp/dist"]) {
		if (!existsSync(join(root, required)))
			throw new Error("missing " + required + "; run deploy/build-all.mjs first");
	}

	console.log("publish build " + buildId);
	for (const entry of ensurePublicRepos(IMAGES.map((spec) => NAMESPACE + "/" + spec.ref)))
		console.log("repo " + entry.repo + ": " + entry.action);
	run("docker", ["login", REGISTRY, "--username", username, "--password-stdin"], {
		input: password + "\n",
	});

	for (const spec of IMAGES.filter((entry) => entry.key !== "server")) {
		const target = registryImageRef(spec, buildId);
		console.log("mirror " + spec.source + " -> " + target);
		run("docker", ["buildx", "imagetools", "create", "--tag", target, spec.source]);
	}

	const serverSpec = imageSpec("server");
	const serverRef = registryImageRef(serverSpec, buildId);
	const buildCommon = [
		"--target", "server-with-artifacts",
		"--build-arg", "BEECODEAI_BUILD_ID=" + buildId,
		"--build-arg", "BUN_VERSION=" + bunVersion,
		"-f", "server/Dockerfile",
	];
	if (arm64Ref) {
		const amd64Ref = serverRef + "-amd64";
		manifestDigest(arm64Ref);
		console.log("build+push " + amd64Ref + " (linux/amd64); arm64 from " + arm64Ref);
		run("docker", ["buildx", "build", "--platform", "linux/amd64", ...buildCommon, "-t", amd64Ref, "--push", "."]);
		run("docker", ["buildx", "imagetools", "create", "--tag", serverRef, "--tag", serverRef.replace(/:[^/]+$/, ":latest"), amd64Ref, arm64Ref]);
	} else {
		console.log("build+push " + serverRef + " (linux/amd64, linux/arm64)");
		run("docker", ["buildx", "build", "--platform", "linux/amd64,linux/arm64", ...buildCommon, "-t", serverRef, "--push", "."]);
	}

	const refs = [serverRef, ...IMAGES.filter((entry) => entry.key !== "server").map((spec) => registryImageRef(spec, buildId))];
	for (const ref of refs) {
		const expected = manifestDigest(ref);
		const available = platformsOf(ref);
		for (const arch of ["linux/amd64", "linux/arm64"]) {
			if (!available.includes(arch))
				throw new Error(ref + " missing platform " + arch + ": " + available.join(","));
		}
		anonymousPull(ref, "linux/amd64");
		if (localDigest(ref) !== expected) throw new Error(ref + " anonymous digest mismatch");
		if (ref === serverRef) anonymousPull(ref, "linux/arm64");
		console.log("ok " + ref + " " + expected + " [" + available.join(",") + "]");
	}

	if (!arm64Ref) {
		const latestRef = serverRef.replace(/:[^/]+$/, ":latest");
		console.log("promote latest");
		run("docker", ["buildx", "imagetools", "create", "--tag", latestRef, serverRef]);
	}
	const latestRef = serverRef.replace(/:[^/]+$/, ":latest");
	const latest = manifestDigest(latestRef);
	if (latest !== manifestDigest(serverRef)) throw new Error("latest digest mismatch");
	anonymousPull(latestRef, "linux/amd64");
	if (localDigest(latestRef) !== latest) throw new Error("latest anonymous digest mismatch");
	console.log("done: " + latestRef + " -> " + latest);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) await main();
