import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
	closeSync,
	createWriteStream,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	rmSync,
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

export async function buildDaemon(
	context,
	targets = Object.keys(DAEMON_TARGETS),
) {
	for (const target of targets) targetDefinition(target);
	const rawDir = join(context.distDir, ".daemon-raw");
	const args = [
		"--prefix",
		"daemon",
		"run",
		"build:production",
		"--",
		"--output",
		rawDir,
	];
	for (const target of targets) args.push("--target", target);
	try {
		run(npm, args, {
			env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId },
		});
		const { MANAGED_RUNTIME_MANIFEST } = await import(
			"../daemon/src/runtime/managed-runtime-manifest.js"
		);
		let windowsDesktopPath;
		let windowsDesktopAuditPath;
		if (targets.includes("windows-x64")) {
			const windowsOutput = join(context.distDir, "windows");
			const windowsDaemon = join(rawDir, "beecodeai-windows-x64.exe");
			run(process.execPath, [
				"desktop/scripts/build-windows.mjs",
				windowsDaemon,
				windowsOutput,
				context.buildId,
			]);
			windowsDesktopPath = join(repoRoot, "desktop", "src-tauri", "target", "x86_64-pc-windows-msvc", "release", "beecodeai-desktop.exe");
			windowsDesktopAuditPath = join(windowsOutput, "beecodeai-desktop-windows-x64.audit.json");
		}
		return packageDaemonArtifacts({
			...context,
			rawDir,
			outputDir: join(context.distDir, "daemon"),
				releaseDir: join(repoRoot, "daemon", "release"),
				windowsSetupPath: windowsDesktopPath
					? join(context.distDir, "windows", "BeeCodeAI-Setup.exe")
					: process.env.BEECODEAI_WINDOWS_SETUP,
				windowsDesktopPath,
				windowsDesktopAuditPath,
			targets,
			runtimeManifest: MANAGED_RUNTIME_MANIFEST,
		});
	} finally {
		rmSync(rawDir, { recursive: true, force: true });
	}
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

export function buildApp(context) {
	const output = join(context.distDir, "app");
	run(
		npm,
		["--prefix", "webapp", "run", "build:android", "--", "--output", output],
		{
			env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId },
		},
	);
	const actual = readdirSync(output).sort();
	if (JSON.stringify(actual) !== JSON.stringify(["dev.apk", "prod.apk"])) {
		throw new Error(`Unexpected Android output: ${actual.join(", ")}`);
	}
}
