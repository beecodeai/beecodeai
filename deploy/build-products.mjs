import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	createReadStream,
	createWriteStream,
	existsSync,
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

/**
 * 发布/验收制品必须从干净的提交构建：脏工作区构建会把 base commit 写进 metadata，
 * 使验收证据无法对应最终提交（曾因此被退回重来）。
 */
export function assertCleanReleaseBuild(statusOutput) {
	const status = statusOutput.trim();
	if (status) {
		throw new Error(
			`发布制品必须从干净的提交构建；检测到工作区未提交的改动：\n${status}`,
		);
	}
}

/**
 * 工作区相对 HEAD 的非忽略改动（含未跟踪文件）；无 .git（源码 tarball 构建）时返回空串。
 * 未跟踪文件也可能进入制品：例如 server/drizzle 下新增的迁移 SQL 会被 Docker 构建上下文打进镜像。
 */
export function readWorkingTreeStatus(repositoryRoot = repoRoot) {
	if (!existsSync(join(repositoryRoot, ".git"))) return "";
	return execFileSync("git", ["status", "--porcelain", "--untracked-files=normal"], {
		cwd: repositoryRoot,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "ignore"],
	});
}

export function prepareBuild(options = {}) {
	if (options.requireClean) assertCleanReleaseBuild(readWorkingTreeStatus());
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
		windowsDesktopFeedDir: join(windowsOutput, "desktop-feed"),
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

/** Linux host 目标 → cargo zigbuild 交叉三元组；host 与 daemon 打进同一个平台包。 */
export const LINUX_HOST_TARGETS = Object.freeze({
	"linux-x64": { triple: "x86_64-unknown-linux-gnu", arch: "x64" },
	"linux-arm64": { triple: "aarch64-unknown-linux-gnu", arch: "arm64" },
});

const hostBinaryName = "beecodeai-desktop";

/** macOS host 目标 → cargo zigbuild 交叉三元组；minos 固定 13.0（与现网一致）。 */
export const MACOS_HOST_TARGETS = Object.freeze({
	"macos-x64": { triple: "x86_64-apple-darwin", arch: "x64" },
	"macos-arm64": { triple: "aarch64-apple-darwin", arch: "arm64" },
});

const MACOS_DEPLOYMENT_TARGET = "13.0";
/** 能产出 LC_BUILD_VERSION minos=13.0 的 zig：默认 cargo-zigbuild 会走 python-ziglang 0.17（minos 15.0）。 */
const REQUIRED_ZIG_PREFIX = "0.15.";

/** zig 命令来源：BEECODEAI_ZIG / CARGO_ZIGBUILD_ZIG_COMMAND / PATH zig；不硬编码本机路径。 */
export function resolveMacosZig(spawn = spawnSync) {
	// BEECODEAI_ZIG 是用户显式指定，优先于 cargo-zigbuild 约定的 CARGO_ZIGBUILD_ZIG_COMMAND。
	const explicit =
		process.env.BEECODEAI_ZIG?.trim() || process.env.CARGO_ZIGBUILD_ZIG_COMMAND?.trim();
	if (explicit) return explicit;
	const located = spawn("which", ["zig"], { encoding: "utf8" });
	if (located.error || located.status !== 0 || !located.stdout.trim()) {
		throw new Error(
			"macOS host build requires zig 0.15.x; set BEECODEAI_ZIG or CARGO_ZIGBUILD_ZIG_COMMAND (see docs/release-build.md)",
		);
	}
	return located.stdout.trim();
}

function assertZigVersion(command, spawn) {
	const result = spawn(command, ["version"], { encoding: "utf8" });
	if (result.error || result.status !== 0) {
		throw new Error(`macOS host build could not run zig (${command}); install zig 0.15.x`);
	}
	const version = result.stdout.trim();
	if (!version.startsWith(REQUIRED_ZIG_PREFIX)) {
		throw new Error(
			`macOS host build requires zig ${REQUIRED_ZIG_PREFIX}x (got ${version}); default cargo-zigbuild python-ziglang produces minos 15.0`,
		);
	}
	return version;
}

/** macOS host 前置：cargo-zigbuild + zig 0.15.x + rust apple target；缺失明确失败。 */
export function assertMacosHostToolchain(targets, spawn = spawnSync) {
	if (!commandSucceeds(spawn, "cargo-zigbuild", ["--version"])) {
		throw new Error("macOS host build requires cargo-zigbuild");
	}
	const zig = resolveMacosZig(spawn);
	assertZigVersion(zig, spawn);
	for (const triple of [
		...new Set(targets.map((target) => MACOS_HOST_TARGETS[target]?.triple).filter(Boolean)),
	]) {
		if (!rustTargetInstalled(spawn, triple)) {
			throw new Error(
				`macOS host build requires rust target ${triple}; run \`rustup target add ${triple}\``,
			);
		}
	}
	return zig;
}

function assertMacosHostArchitecture(binaryPath, arch) {
	const result = spawnSync("file", ["-b", binaryPath], { encoding: "utf8" });
	if (result.error || result.status !== 0) {
		throw new Error(`Cannot verify macOS host architecture: file unavailable for ${binaryPath}`);
	}
	const described = result.stdout.trim();
	const expected = arch === "arm64" ? "arm64" : "x86_64";
	if (!described.includes("Mach-O") || !described.includes(expected)) {
		throw new Error(
			`macOS host architecture mismatch: ${binaryPath} is "${described}", expected ${expected}`,
		);
	}
}

function auditMacosHost(context, binaryPath, target, arch) {
	const bytes = readFileSync(binaryPath);
	if (!bytes.includes(Buffer.from(context.buildId))) {
		throw new Error(
			`macOS host ${target} does not embed Build ID ${context.buildId}; check BEECODEAI_BUILD_ID injection`,
		);
	}
	assertMacosHostArchitecture(binaryPath, arch);
	return {
		buildId: context.buildId,
		arch,
		file: hostBinaryName,
		sha256: sha256(binaryPath),
		size: bytes.length,
	};
}

/**
 * 为 macos-x64 / macos-arm64 构建 Rust host（beecodeai-desktop，headless）。前置（cargo-zigbuild /
 * zig 0.15.x / rust target）缺失明确失败；minos 由 macbook 上的 otool/vtool 断言 13.0。
 */
export function buildMacHosts(context, targets = Object.keys(MACOS_HOST_TARGETS)) {
	const selected = targets.filter((target) => Object.hasOwn(MACOS_HOST_TARGETS, target));
	const desktopByTarget = {};
	if (selected.length === 0) return desktopByTarget;
	const zig = assertMacosHostToolchain(selected);
	for (const target of selected) {
		const { triple, arch } = MACOS_HOST_TARGETS[target];
		const cwd = join(repoRoot, "daemon", "desktop", "src-tauri");
		run("cargo", ["zigbuild", "--target", triple, "--release", "--no-default-features"], {
			cwd,
			env: {
				...process.env,
				BEECODEAI_BUILD_ID: context.buildId,
				MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET,
				CARGO_ZIGBUILD_ZIG_COMMAND: zig,
			},
		});
		const binaryPath = join(cwd, "target", triple, "release", hostBinaryName);
		if (!existsSync(binaryPath)) {
			throw new Error(`macOS host build did not produce ${binaryPath}`);
		}
		desktopByTarget[target] = {
			binaryPath,
			audit: auditMacosHost(context, binaryPath, target, arch),
		};
	}
	return desktopByTarget;
}


function commandSucceeds(spawn, command, args) {
	const result = spawn(command, args, { stdio: "ignore" });
	return !result.error && result.status === 0;
}

function rustTargetInstalled(spawn, triple) {
	const rustup = spawn("rustup", ["target", "list", "--installed"], {
		encoding: "utf8",
	});
	if (!rustup.error && rustup.status === 0) {
		return rustup.stdout.split(/\r?\n/).some((line) => line.trim() === triple);
	}
	const sysroot = spawn("rustc", ["--print", "sysroot"], { encoding: "utf8" });
	if (sysroot.error || sysroot.status !== 0) return false;
	return existsSync(join(sysroot.stdout.trim(), "lib", "rustlib", triple, "lib"));
}

/** 前置缺失就明确失败：不静默跳过 host，避免产出缺 beecodeai-desktop 的包。 */
export function assertLinuxHostToolchain(targets, spawn = spawnSync) {
	if (!commandSucceeds(spawn, "cargo-zigbuild", ["--version"])) {
		throw new Error(
			"Linux host build requires cargo-zigbuild; install it before building Linux daemon targets",
		);
	}
	if (!commandSucceeds(spawn, "zig", ["version"])) {
		throw new Error(
			"Linux host build requires zig (cargo-zigbuild uses it as linker); install zig and put it on PATH",
		);
	}
	const triples = [
		...new Set(
			targets
				.map((target) => LINUX_HOST_TARGETS[target]?.triple)
				.filter(Boolean),
		),
	];
	for (const triple of triples) {
		if (!rustTargetInstalled(spawn, triple)) {
			throw new Error(
				`Linux host build requires rust target ${triple}; run \`rustup target add ${triple}\``,
			);
		}
	}
}

function assertLinuxHostArchitecture(binaryPath, arch) {
	let verified = false;
	// 强制英文输出：binutils 在非英文 locale 下会把 "Machine:" 本地化，导致解析为空。
	const localeEnv = { ...process.env, LC_ALL: "C", LANG: "C" };
	const fileResult = spawnSync("file", ["-b", binaryPath], {
		encoding: "utf8",
		env: localeEnv,
	});
	if (!fileResult.error && fileResult.status === 0) {
		const described = fileResult.stdout.trim();
		const expected =
			arch === "arm64" ? ["aarch64", "ARM64"] : ["x86-64", "x86_64"];
		if (!expected.some((needle) => described.includes(needle))) {
			throw new Error(
				`Linux host architecture mismatch: ${binaryPath} is "${described}", expected ${arch}`,
			);
		}
		verified = true;
	}
	const readelfResult = spawnSync("readelf", ["-h", binaryPath], {
		encoding: "utf8",
		env: localeEnv,
	});
	if (!readelfResult.error && readelfResult.status === 0) {
		const machine = /Machine:\s*(.+)/.exec(readelfResult.stdout)?.[1]?.trim() ?? "";
		// 解析不到 Machine 行时不据此抛错；file 已验证通过时不因本地化误报。
		if (machine) {
			const expected = arch === "arm64" ? "AArch64" : "X86-64";
			if (!machine.includes(expected)) {
				throw new Error(
					`Linux host architecture mismatch via readelf: "${machine}", expected ${expected}`,
				);
			}
			verified = true;
		}
	}
	if (!verified) {
		throw new Error(
			`Cannot verify Linux host architecture: neither file nor readelf available for ${binaryPath}`,
		);
	}
}

function auditLinuxHost(context, binaryPath, target, arch) {
	const bytes = readFileSync(binaryPath);
	if (!bytes.includes(Buffer.from(context.buildId))) {
		throw new Error(
			`Linux host ${target} does not embed Build ID ${context.buildId}; check BEECODEAI_BUILD_ID injection`,
		);
	}
	if (process.platform === "linux" && process.arch === arch) {
		const reported = execFileSync(binaryPath, ["--build-id"], {
			encoding: "utf8",
		}).trim();
		if (reported !== context.buildId) {
			throw new Error(
				`Linux host ${target} reported Build ID ${reported}, expected ${context.buildId}`,
			);
		}
	} else {
		assertLinuxHostArchitecture(binaryPath, arch);
	}
	return {
		buildId: context.buildId,
		arch,
		file: hostBinaryName,
		sha256: sha256(binaryPath),
		size: bytes.length,
	};
}

/**
 * 为 linux-x64 / linux-arm64 构建 Rust host（beecodeai-desktop，headless），返回
 * `target → { binaryPath, audit }`。前置（cargo-zigbuild / zig / rust target）缺失时明确失败。
 */
export function buildLinuxHosts(
	context,
	targets = Object.keys(LINUX_HOST_TARGETS),
) {
	const selected = targets.filter((target) =>
		Object.hasOwn(LINUX_HOST_TARGETS, target),
	);
	const desktopByTarget = {};
	if (selected.length === 0) return desktopByTarget;
	assertLinuxHostToolchain(selected);
	for (const target of selected) {
		const { triple, arch } = LINUX_HOST_TARGETS[target];
		const cwd = join(repoRoot, "daemon", "desktop", "src-tauri");
		run(
			"cargo",
			[
				"zigbuild",
				"--target",
				triple,
				"--release",
				"--no-default-features",
			],
			{ cwd, env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId } },
		);
		const binaryPath = join(
			cwd,
			"target",
			triple,
			"release",
			hostBinaryName,
		);
		if (!existsSync(binaryPath)) {
			throw new Error(`Linux host build did not produce ${binaryPath}`);
		}
		desktopByTarget[target] = {
			binaryPath,
			audit: auditLinuxHost(context, binaryPath, target, arch),
		};
	}
	return desktopByTarget;
}

/** 下载 tea 制品（按 targets）并随 daemon 制品一起发布到 /dl。 */
export async function packageBuiltDaemon(
	context,
	{
		targets,
		rawDir = join(context.distDir, ".daemon-raw"),
		windowsDesktop,
		desktopByTarget,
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
			desktopByTarget,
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
	const desktopByTarget = {
		...buildLinuxHosts(context, targets),
		...buildMacHosts(context, targets),
	};
	return packageBuiltDaemon(context, {
		targets,
		rawDir: buildDaemonRaw(context, targets),
		desktopByTarget,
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
