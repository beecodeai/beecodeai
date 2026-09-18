import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	cpSync,
	createWriteStream,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	readSync,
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

export function prepareBuild() {
	const gitSha = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).trim();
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
		windowsSetupPath: join(windowsOutput, "BeeCodeAI-Setup.exe"),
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

export function packageBuiltDaemon(
	context,
	{ targets, rawDir = join(context.distDir, ".daemon-raw"), windowsDesktop } = {},
) {
	try {
		return packageDaemonArtifacts({
			...context,
			rawDir,
			outputDir: join(context.distDir, "daemon"),
			releaseDir: join(repoRoot, "daemon", "release"),
			targets,
			...windowsDesktop,
		});
	} finally {
		rmSync(rawDir, { recursive: true, force: true });
	}
}

export function buildDaemon(context, targets = Object.keys(DAEMON_TARGETS)) {
	return packageBuiltDaemon(context, {
		targets,
		rawDir: buildDaemonRaw(context, targets),
	});
}

export function buildDesktop(context, deployment) {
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

async function saveServerImage(image, output) {
	const docker = spawn("docker", ["image", "save", image], {
		cwd: repoRoot,
		stdio: ["ignore", "pipe", "inherit"],
	});
	const completion = new Promise((resolve, reject) => {
		docker.once("error", reject);
		docker.once("close", resolve);
	});
	const [code] = await Promise.all([
		completion,
		pipeline(
			docker.stdout,
			createGzip(),
			createWriteStream(output, { flags: "wx" }),
		),
	]);
	if (code !== 0)
		throw new Error(`docker image save failed with exit code ${code}`);
	const header = Buffer.alloc(2);
	const descriptor = openSync(output, "r");
	try {
		readSync(descriptor, header, 0, 2, 0);
	} finally {
		closeSync(descriptor);
	}
	if (header[0] !== 0x1f || header[1] !== 0x8b)
		throw new Error("Server archive is not gzip");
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
