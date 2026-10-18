import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	createReadStream,
	createWriteStream,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { createGzip } from "node:zlib";

import {
	DAEMON_TARGETS,
	packageDaemonArtifacts,
	targetDefinition,
} from "./daemon-artifacts.mjs";
import { defaultWriteImage } from "./release.mjs";
import { downloadTeaArtifacts } from "./tea-artifacts.mjs";

export { DAEMON_TARGETS, packageDaemonArtifacts };

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const node = process.platform === "win32" ? "node.exe" : "node";
const buildIdPattern =
	/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-[0-9a-f]{12}$/;

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		cwd: repoRoot,
		stdio: "inherit",
		...options,
	});
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${command} failed with exit code ${result.status}`);
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function validBuildId(value) {
	const match = buildIdPattern.exec(value);
	if (!match) return false;
	const [, year, month, day, hour, minute, second] = match.map(Number);
	const date = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day &&
		date.getUTCHours() === hour &&
		date.getUTCMinutes() === minute &&
		date.getUTCSeconds() === second
	);
}

function generateBuildId(gitSha) {
	const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `${timestamp}-${gitSha.slice(0, 12)}`;
}

/**
 * 解析构建所用的 commit：优先 .git；没有 .git 时（源码 tarball / git archive）
 * 读根目录 `git-commit.txt`——该文件用 `$Format:%H$` + export-subst 在归档时展开成 commit。
 * 见 .gitattributes 与 docs/release-build.md「开源构建」。
 */
function resolveGitSha() {
	try {
		const sha = execFileSync("git", ["rev-parse", "HEAD"], {
			cwd: repoRoot,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		if (/^[0-9a-f]{40}$/.test(sha)) return sha;
	} catch {
		// 无 .git 或不是 git 仓库，走 tarball fallback。
	}
	let raw = "";
	try {
		raw = readFileSync(join(repoRoot, "git-commit.txt"), "utf8");
	} catch {
		// 文件不存在，下面统一报错。
	}
	const match = /[0-9a-f]{40}/.exec(raw);
	if (match) return match[0];
	throw new Error(
		"Cannot resolve Git commit: no .git and git-commit.txt has no expanded commit hash",
	);
}

export function prepareBuild() {
	const gitSha = resolveGitSha();
	if (!/^[0-9a-f]{40}$/.test(gitSha))
		throw new Error(`Invalid Git commit ID: ${gitSha}`);
	const buildId = process.env.BEECODEAI_BUILD_ID ?? generateBuildId(gitSha);
	if (!validBuildId(buildId))
		throw new Error(`Invalid BEECODEAI_BUILD_ID: ${buildId}`);
	if (!gitSha.startsWith(buildId.slice(-12)))
		throw new Error("Build ID Git suffix does not match HEAD");
	const distDir = join(repoRoot, "dist");
	rmSync(distDir, { recursive: true, force: true });
	mkdirSync(distDir, { recursive: true });
	writeFileSync(
		join(distDir, "build-info.json"),
		`${JSON.stringify({ buildId }, null, 2)}\n`,
	);
	return { buildId, gitSha, distDir };
}

export function buildDaemonRaw(
	context,
	targets = Object.keys(DAEMON_TARGETS),
) {
	for (const target of targets) targetDefinition(target);
	const rawDir = join(context.distDir, ".daemon-raw");
	const args = [
		"run",
		"--cwd",
		"daemon",
		"build:production",
		"--",
		"--output",
		rawDir,
	];
	for (const target of targets) args.push("--target", target);
	run("bun", args, {
		env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId },
	});
	return rawDir;
}

export function buildWindowsDesktop(context, deployment, rawDir) {
	const windowsOutput = join(context.distDir, "windows");
	run(node, [
		"daemon/desktop/scripts/build-windows.mjs",
		join(rawDir, "beecodeai-windows-x64.exe"),
		windowsOutput,
		context.buildId,
		"--deployment",
		deployment,
	]);
	const windowsDesktopAuditPath = join(
		windowsOutput,
		"beecodeai-desktop-windows-x64.audit.json",
	);
	const audit = JSON.parse(readFileSync(windowsDesktopAuditPath, "utf8"));
	if (audit.deployment !== deployment)
		throw new Error(
			`Desktop deployment mismatch: expected ${deployment}, got ${audit.deployment}`,
		);
	return {
		windowsSetupPath: join(windowsOutput, "beecodeai-windows-x64-setup.exe"),
		windowsDesktopPath: join(
			repoRoot,
			"daemon",
			"desktop",
			"src-tauri",
			"target",
			"x86_64-pc-windows-msvc",
			"release",
			"beecodeai-desktop.exe",
		),
		windowsDesktopAuditPath,
	};
}

/** 下载 tea 制品（按 targets）并随 daemon 制品一起发布到 /dl。 */
export async function packageBuiltDaemon(
	context,
	{
		targets,
		rawDir = join(context.distDir, ".daemon-raw"),
		windowsDesktop,
		skipWindowsSetup = false,
		teaDir,
	} = {},
) {
	const outputDir = join(context.distDir, "daemon");
	const downloadDir =
		teaDir ?? mkdtempSync(join(context.distDir, ".tea-artifacts-"));
	try {
		const teaTools = await downloadTeaArtifacts({
			outputDir: downloadDir,
			targets,
		});
		return packageDaemonArtifacts({
			...context,
			rawDir,
			outputDir,
			releaseDir: join(repoRoot, "daemon", "release"),
			targets,
			skipWindowsSetup,
			...windowsDesktop,
			tools: teaTools.map((entry) => ({
				sourcePath: join(downloadDir, entry.file),
				metadata: entry,
			})),
		});
	} finally {
		rmSync(rawDir, { recursive: true, force: true });
		if (!teaDir) rmSync(downloadDir, { recursive: true, force: true });
	}
}

export async function buildDaemon(context, targets = Object.keys(DAEMON_TARGETS)) {
	return packageBuiltDaemon(context, {
		targets,
		rawDir: buildDaemonRaw(context, targets),
	});
}

export async function buildDesktop(context, deployment) {
	const targets = ["windows-x64"];
	const rawDir = buildDaemonRaw(context, targets);
	const windowsDesktop = buildWindowsDesktop(context, deployment, rawDir);
	return packageBuiltDaemon(context, { targets, rawDir, windowsDesktop });
}

function inspectServerImage(image, buildId) {
	const output = execFileSync(
		"docker",
		["image", "inspect", image, "--format", "{{json .Config}}"],
		{
			cwd: repoRoot,
			encoding: "utf8",
		},
	);
	const config = JSON.parse(output.trim());
	if (!config.Env?.includes(`BEECODEAI_BUILD_ID=${buildId}`))
		throw new Error("Server Build ID mismatch");
	if (config.Labels?.["org.opencontainers.image.revision"] !== buildId) {
		throw new Error("Server revision label mismatch");
	}
}

// 与 release.mjs 依赖镜像导出一致：buildx --output type=docker 物化完整平台
// 镜像；defaultWriteImage 内部调用 assertImageArchiveComplete 校验归档确实
// 含 manifest.json 引用的全部 blob（docker image save 在 content store 只剩
// 索引时会静默产出残缺归档）。server.docker 保持 gzip 归档。
export async function saveServerImage(
	image,
	output,
	{ spawn = spawnSync } = {},
) {
	const tarPath = `${output}.tar`;
	try {
		defaultWriteImage(image, tarPath, spawn);
		await pipeline(
			createReadStream(tarPath),
			createGzip(),
			createWriteStream(output, { flags: "wx" }),
		);
	} finally {
		rmSync(tarPath, { force: true });
	}
}

export async function buildServer(context) {
	// Server 镜像部署无关：Web 标题/部署代号由运行期 BEECODEAI_SERVER_DEPLOYMENT 决定。
	const image = `beecodeai-server:${context.buildId}`;
	run("docker", [
		"build",
		"--build-arg",
		`BEECODEAI_BUILD_ID=${context.buildId}`,
		"-f",
		"server/Dockerfile",
		"-t",
		image,
		".",
	]);
	inspectServerImage(image, context.buildId);
	await saveServerImage(image, join(context.distDir, "server.docker"));
}

export function buildApp(context, deployment) {
	const output = join(context.distDir, "app");
	run(
		npm,
		["--prefix", "webapp", "run", "build:android", "--", "--output", output, "--deployment", deployment],
		{
			env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId, BEECODEAI_APP_ENV: deployment },
		},
	);
	const actual = readdirSync(output).sort();
	if (JSON.stringify(actual) !== JSON.stringify(["dev.apk", "prod.apk"])) {
		throw new Error(`Unexpected Android output: ${actual.join(", ")}`);
	}
}

export function packageRuntimeTestBundle(context) {
	const sourceRoot = join(repoRoot, "deploy", "acceptance");
	const outputDir = join(context.distDir, "acceptance");
	const stagingRoot = join(context.distDir, ".acceptance-controller");
	rmSync(outputDir, { recursive: true, force: true });
	rmSync(stagingRoot, { recursive: true, force: true });
	mkdirSync(outputDir, { recursive: true });
	mkdirSync(stagingRoot, { recursive: true });
	try {
		for (const name of ["bin", "cli", "environment", "verifier"]) {
			cpSync(join(sourceRoot, name), join(stagingRoot, name), { recursive: true });
		}
		for (const name of ["package.json", "package-lock.json"]) {
			cpSync(join(sourceRoot, name), join(stagingRoot, name));
		}
		const wsSource = join(sourceRoot, "node_modules", "ws");
		if (!statSync(wsSource, { throwIfNoEntry: false })) {
			throw new Error(
				`Acceptance bundle dependency missing: ${wsSource}. Hydrate deploy/acceptance/node_modules via the configured workdir cache before building; build does not install dependencies.`,
			);
		}
		cpSync(wsSource, join(stagingRoot, "node_modules", "ws"), { recursive: true });
		chmodSync(join(stagingRoot, "bin", "beecodeai-runtime-test.mjs"), 0o755);
		writeFileSync(
			join(stagingRoot, "build-info.json"),
			`${JSON.stringify(
				{
					schemaVersion: 1,
					buildId: context.buildId,
					gitSha: context.gitSha,
				},
				null,
				2,
			)}\n`,
		);
		const bundlePath = join(outputDir, "beecodeai-runtime-test.tar.gz");
		run("tar", ["-czf", bundlePath, "-C", stagingRoot, "."]);
		const auditPath = join(outputDir, "beecodeai-runtime-test.audit.json");
		const stats = statSync(bundlePath);
		writeFileSync(
			auditPath,
			`${JSON.stringify(
				{
					schemaVersion: 1,
					buildId: context.buildId,
					gitSha: context.gitSha,
					entry: "bin/beecodeai-runtime-test.mjs",
					file: "beecodeai-runtime-test.tar.gz",
					sha256: sha256(bundlePath),
					size: stats.size,
				},
				null,
				2,
			)}\n`,
		);
		return { bundlePath, auditPath };
	} finally {
		rmSync(stagingRoot, { recursive: true, force: true });
	}
}

export function buildRuntimeTestBundle(context) {
	return packageRuntimeTestBundle(context);
}
