import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { acquireBuildLock, hostTargetDir, refreshCargoSourceMtimes } from "./cargo-cache.mjs";
import {
	DAEMON_TARGETS,
	packageDaemonArtifacts,
	targetDefinition,
} from "./daemon-artifacts.mjs";
import { assertImageArchiveComplete } from "./images.mjs";
import { readBunVersion } from "./tool-versions.mjs";

export { DAEMON_TARGETS, packageDaemonArtifacts };

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const bunVersion = readBunVersion(repoRoot);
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

/**
 * buildId 的时间戳（UTC）换算成 versionCode：分钟数。
 *
 * versionCode 是 Android 判断「哪一次构建更新」的唯一依据，必须单调递增。
 * 从 buildId 派生就不用人工维护版本号，也不会因为忘记递增让新包装不上去；
 * 上限 2147483647（int32），按分钟数算到 5962 年才用完。
 */
export function androidVersionCode(buildId) {
	if (!validBuildId(buildId)) throw new Error(`buildId 无法解析：${buildId}`);
	const [, year, month, day, hour, minute, second] = buildIdPattern
		.exec(buildId)
		.map(Number);
	const versionCode = Math.floor(
		Date.UTC(year, month - 1, day, hour, minute, second) / 60000,
	);
	if (versionCode < 1 || versionCode > 2147483647)
		throw new Error(`versionCode 超出 Android 允许范围：${versionCode}`);
	return versionCode;
}

function generateBuildId(gitSha) {
	const timestamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	return `${timestamp}-${gitSha.slice(0, 12)}`;
}

/**
 * 解析构建所用的 commit：优先 .git；没有 .git 时（源码 tarball / git archive）
 * 读根目录 `git-commit.txt`——该文件用 `$Format:%H$` + export-subst 在归档时展开成 commit。
 * 见 .gitattributes。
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
	const deployment = options.deployment ?? "prod";
	const buildDir = join(repoRoot, "build");
	rmSync(buildDir, { recursive: true, force: true });
	mkdirSync(buildDir, { recursive: true });
	const distDir = join(repoRoot, "dist");
	rmSync(join(distDir, "release"), { recursive: true, force: true });
	rmSync(join(distDir, "acceptance"), { recursive: true, force: true });
	mkdirSync(distDir, { recursive: true });
	writeFileSync(
		join(distDir, "build-info.json"),
		`${JSON.stringify({ schemaVersion: 1, buildId, gitSha, createdAt: Date.now(), deployment }, null, 2)}\n`,
	);
	return { buildId, gitSha, buildDir, distDir, deployment };
}

export function buildDaemonRaw(
	context,
	targets = Object.keys(DAEMON_TARGETS),
) {
	for (const target of targets) targetDefinition(target);
	const rawDir = join(context.buildDir, "daemon");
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

/**
 * 在宿主构建 webapp 产物（`webapp/dist`），供 Windows 桌面、APK 与 Server 镜像共用。
 * 三处输入相同（同一个 buildId + 部署代号），所以只该构建一次。
 */
export function buildWebappDist(context, deployment) {
	const output = join(repoRoot, "webapp", "dist");
	rmSync(output, { recursive: true, force: true });
	run(npm, ["--prefix", "webapp", "run", "build:production", "--", "--output", output], {
		env: {
			...process.env,
			BEECODEAI_BUILD_ID: context.buildId,
			BEECODEAI_APP_ENV: deployment,
		},
	});
	return output;
}

/** 在宿主构建 server 产物（`build/server-dist`：bin/ + licenses/）；镜像只 COPY，不再编译。 */
export function buildServerDist(context) {
	const output = join(context.buildDir, "server-dist");
	rmSync(output, { recursive: true, force: true });
	run(
		"bun",
		[
			"run",
			"--cwd",
			"server",
			"build:production",
			"--",
			"--output",
			output,
			"--deployment",
			context.deployment ?? "prod",
		],
		{ env: { ...process.env, BEECODEAI_BUILD_ID: context.buildId } },
	);
	return output;
}

export function buildWindowsDesktop(context, deployment, rawDir, options = {}) {
	const windowsOutput = join(context.buildDir, "desktop", "windows");
	// build-all 会先构建一次共用产物并传进来；单独跑本入口时自己构建。
	if (!options.webappDist) buildWebappDist(context, deployment);
	const baseArgs = [
		"daemon/desktop/scripts/build-windows.mjs",
		join(rawDir, "beecodeai-windows-x64.exe"),
		windowsOutput,
		context.buildId,
		"--deployment",
		deployment,
		"--webapp-dist-ready",
	];
	run(node, baseArgs);
	return {
		setupPath: join(windowsOutput, "beecodeai-setup-windows-x64.exe"),
		feedDir: join(windowsOutput, "desktop-feed"),
		// 编译在容器里完成，产物由容器直接写到 raw/（宿主机缓存目录见 deploy/cargo-cache.mjs）。
		desktopPath: join(windowsOutput, "raw", "beecodeai-desktop.exe"),
		auditPath: join(windowsOutput, "beecodeai-desktop-windows-x64.audit.json"),
	};
}

/** Linux host 目标 → cargo zigbuild 交叉三元组；host 与 daemon 打进同一个平台包。 */
export const LINUX_HOST_TARGETS = Object.freeze({
	"linux-x64": { triple: "x86_64-unknown-linux-gnu", arch: "x64" },
	"linux-arm64": { triple: "aarch64-unknown-linux-gnu", arch: "arm64" },
});

const hostBinaryName = "beecodeai-desktop";

/**
 * 宿主二进制的共享编译目录（Linux/macOS 四个 target 共用，换工作区可复用）。
 * 刷新 mtime、编译、复制产物要在同一把锁里做，见 cargo-cache.mjs。
 */
function prepareHostTargetDir() {
	const targetDir = hostTargetDir();
	try {
		mkdirSync(targetDir, { recursive: true });
	} catch (error) {
		throw new Error(
			`宿主二进制编译缓存目录不可用：${targetDir}（${error.code ?? error.message}）；修好权限或删掉该目录后重试`,
			{ cause: error },
		);
	}
	return targetDir;
}

/** 在共享编译目录的锁里完成「刷新 mtime → 编译 → 复制产物」。 */
function buildHostBinaryLocked({ context, target, targetDir, triple, compile }) {
	const lock = acquireBuildLock(join(targetDir, ".build.flock"));
	try {
		refreshCargoSourceMtimes(repoRoot);
		compile(lock.fd);
		return stageHostBinary(context, target, join(targetDir, triple, "release", hostBinaryName));
	} finally {
		lock.release();
	}
}

/**
 * 持有外层 build lock 时把制品复制到本次构建目录；后续审计与装配只读自己的副本。
 */
function stageHostBinary(context, target, compiledPath) {
	if (!existsSync(compiledPath)) {
		throw new Error(`host build did not produce ${compiledPath}`);
	}
	const staged = join(context.buildDir, "desktop", "hosts", target, hostBinaryName);
	mkdirSync(dirname(staged), { recursive: true });
	cpSync(compiledPath, staged);
	return staged;
}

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
	const targetDir = prepareHostTargetDir();
	for (const target of selected) {
		const { triple, arch } = MACOS_HOST_TARGETS[target];
		const cwd = join(repoRoot, "daemon", "desktop", "src-tauri");
		const binaryPath = buildHostBinaryLocked({
			context,
			target,
			targetDir,
			triple,
			compile: (lockFd) =>
				run("cargo", ["zigbuild", "--target", triple, "--release", "--no-default-features"], {
					cwd,
					stdio: ["inherit", "inherit", "inherit", lockFd],
					env: {
						...process.env,
						BEECODEAI_BUILD_ID: context.buildId,
						MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET,
						CARGO_ZIGBUILD_ZIG_COMMAND: zig,
						CARGO_TARGET_DIR: targetDir,
					},
				}),
		});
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
		const reported = execFileSync(binaryPath, ["version"], {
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
	const targetDir = prepareHostTargetDir();
	for (const target of selected) {
		const { triple, arch } = LINUX_HOST_TARGETS[target];
		const cwd = join(repoRoot, "daemon", "desktop", "src-tauri");
		const binaryPath = buildHostBinaryLocked({
			context,
			target,
			targetDir,
			triple,
			compile: (lockFd) =>
				run(
					"cargo",
					[
						"zigbuild",
						"--target",
						triple,
						"--release",
						"--no-default-features",
					],
					{
						cwd,
						stdio: ["inherit", "inherit", "inherit", lockFd],
						env: {
							...process.env,
							BEECODEAI_BUILD_ID: context.buildId,
							CARGO_TARGET_DIR: targetDir,
						},
					},
				),
		});
		desktopByTarget[target] = {
			binaryPath,
			audit: auditLinuxHost(context, binaryPath, target, arch),
		};
	}
	return desktopByTarget;
}

/** 组装 build/server-artifacts/<buildId>/：13 个物理制品 + metadata.json。 */
export async function packageBuiltDaemon(
	context,
	{ targets, rawDir = join(context.buildDir, "daemon"), windowsDesktop, desktopByTarget, appPath } = {},
) {
	const outputDir = join(context.buildDir, "server-artifacts", context.buildId);
	return packageDaemonArtifacts({
		buildId: context.buildId,
		gitSha: context.gitSha,
		createdAt: context.createdAt,
		rawDir,
		outputDir,
		targets,
		desktopByTarget,
		windowsDesktop,
		appPath,
	});
}

/**
 * 把「已有制品目录」暂存到 build/ 之外。
 *
 * build-app-server 会先 `prepareBuild` 清空 `build/`；如果 --artifacts 指的就是
 * `build/server-artifacts/<B>`，不先挪走就会被自己删掉。同一文件系统用 rename（瞬间完成），
 * 跨盘才退化成复制。返回暂存后的目录。
 */
export function stageArtifactSource(sourceDir, { repoRoot, buildId }) {
	const staged = join(repoRoot, `.app-server-stage-${buildId}`);
	rmSync(staged, { recursive: true, force: true });
	if (isInside(sourceDir, join(repoRoot, "build"))) {
		renameSync(sourceDir, staged);
	} else {
		cpSync(sourceDir, staged, { recursive: true });
	}
	return staged;
}

/** 把暂存目录放回目标位置（同样优先 rename）。 */
export function commitStagedArtifacts(stagedDir, targetDir) {
	mkdirSync(dirname(targetDir), { recursive: true });
	try {
		renameSync(stagedDir, targetDir);
	} catch {
		cpSync(stagedDir, targetDir, { recursive: true });
		rmSync(stagedDir, { recursive: true, force: true });
	}
}

function isInside(candidate, parent) {
	const rel = relative(parent, candidate);
	return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

/**
 * 主机版 APK 产出后补进 metadata：13 条运行期制品 + 1 条 `app-server`。
 *
 * 两阶段的原因：APK 自己的 sha256 要等包打出来才知道，打进包里那份只能是 13 条。
 * 这里写的是发布用的最终清单（14 条），不回写已经打进 APK 的那份，也不改 buildId。
 */
export function appendAppServerArtifact(context, apkPath) {
	const outputDir = join(context.buildDir, "server-artifacts", context.buildId);
	const metadataPath = join(outputDir, "metadata.json");
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	const fileName = "beecodeai-app-android-server.apk";
	const destination = join(outputDir, fileName);
	cpSync(apkPath, destination);
	metadata.files = metadata.files.filter((entry) => entry.kind !== "app-server");
	metadata.files.push({
		file: fileName,
		kind: "app-server",
		platform: "android",
		arch: "universal",
		format: "apk",
		displayName: `艺爪编程主机-${context.buildId}.apk`,
		sha256: sha256(destination),
		size: statSync(destination).size,
		storedFile: fileName,
		storedSize: statSync(destination).size,
		storedSha256: sha256(destination),
	});
	writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
	return metadata;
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
	const webappDist = buildWebappDist(context, deployment);
	const windowsDesktop = buildWindowsDesktop(context, deployment, rawDir, { webappDist });
	return packageBuiltDaemon(context, { targets, rawDir, windowsDesktop });
}

/**
 * macOS GUI 安装包：Tauri App + 接入器 + ad-hoc 签名 + DMG。
 * 只在 macOS arm64 宿主可用：Tauri 交叉编译不是本入口的职责。
 * 正式分发要 Developer ID + 公证，这里只产本机可用的开发包。
 */
export async function buildMacosDesktop(context, deployment) {
	if (process.platform !== "darwin" || process.arch !== "arm64")
		throw new Error("macOS 桌面安装包只能在 macOS arm64 宿主构建");
	buildWebappDist(context, deployment);
	const rawDir = buildDaemonRaw(context, ["macos-arm64"]);
	run(node, [
		"daemon/desktop/scripts/build-macos.mjs",
		join(rawDir, "beecodeai-darwin-arm64"),
		join(context.buildDir, "desktop", "macos"),
		context.buildId,
		"--deployment",
		deployment,
		"--git-sha",
		context.gitSha,
	]);
}

/** 桌面安装包平台；缺省 windows-x64，保持改动前的行为。 */
export const DESKTOP_PLATFORMS = Object.freeze(["windows-x64", "macos-arm64"]);

export function parseDesktopPlatform(value) {
	const platform = value ?? DESKTOP_PLATFORMS[0];
	if (DESKTOP_PLATFORMS.includes(platform)) return platform;
	throw new Error(`不支持的桌面平台：${platform}；可选 ${DESKTOP_PLATFORMS.join("、")}`);
}

/** Server 镜像可选架构；顺序即构建顺序（amd64 在前，常用架构先跑）。 */
export const SERVER_ARCHES = Object.freeze(["amd64", "arm64"]);

/**
 * 解析 --server-arch：缺省/`all` 等价于双架构（改动前的固定行为）。
 * 逗号分隔、容忍空白、去重后按 SERVER_ARCHES 归一顺序；未知架构明确失败。
 */
export function parseServerArch(value) {
	const raw = typeof value === "string" ? value.trim() : "all";
	const items = raw.split(",").map((item) => item.trim()).filter(Boolean);
	if (items.length === 0) {
		throw new Error("--server-arch 需要一个值：all、amd64、arm64 或逗号组合（如 amd64,arm64）");
	}
	const unknown = items.filter((item) => item !== "all" && !SERVER_ARCHES.includes(item));
	if (unknown.length > 0) {
		throw new Error(
			`不支持的 Server 架构：${unknown.join(", ")}；可选 all、${SERVER_ARCHES.join("、")}`,
		);
	}
	if (items.includes("all") && items.length > 1) {
		throw new Error("--server-arch 的 all 不能与具体架构同时指定");
	}
	if (items.includes("all")) return [...SERVER_ARCHES];
	return SERVER_ARCHES.filter((arch) => items.includes(arch));
}

/** 镜像里不出这三类制品：它们改由服务端按需从 CDN 取。 */
export const REMOTE_ONLY_KINDS = Object.freeze(new Set(["setup", "update", "app-server"]));

/**
 * 生成只装进镜像的制品目录：剔除远程制品，但 metadata.json 仍是完整清单。
 * Dockerfile 的 COPY 是目录级、不能按文件名排除，所以镜像目录单独生成。
 */
export function stageImageArtifacts(context) {
	const fullDir = join(context.buildDir, "server-artifacts", context.buildId);
	const imageDir = join(context.buildDir, "server-artifacts-image", context.buildId);
	const metadata = JSON.parse(readFileSync(join(fullDir, "metadata.json"), "utf8"));
	rmSync(imageDir, { recursive: true, force: true });
	mkdirSync(imageDir, { recursive: true });
	for (const entry of metadata.files) {
		if (REMOTE_ONLY_KINDS.has(entry.kind)) continue;
		copyFileSync(join(fullDir, entry.storedFile), join(imageDir, entry.storedFile));
	}
	copyFileSync(join(fullDir, "metadata.json"), join(imageDir, "metadata.json"));
	return { fullDir, imageDir, metadata };
}

export async function buildServer(context, arches = SERVER_ARCHES, options = {}) {
	// 镜像只做装配：先在本机构建 web 与 server 产物（都与架构无关，一份服务两个架构）。
	if (!options.webappDist) buildWebappDist(context, context.deployment ?? "prod");
	buildServerDist(context);
	stageImageArtifacts(context);
	for (const arch of arches) {
		const output = join(context.buildDir, `beecodeai-server-${arch}.docker`);
		rmSync(output, { force: true });
		run("docker", [
			"buildx",
			"build",
			"--target",
			"server-with-artifacts",
			"--build-arg",
			`BEECODEAI_BUILD_ID=${context.buildId}`,
			"--build-arg",
			`BUN_VERSION=${bunVersion}`,
			"--platform",
			`linux/${arch}`,
			"-t",
			`beecodeai-server:${context.buildId}`,
			"--output",
			`type=docker,dest=${output},name=beecodeai-server:${context.buildId}`,
			"-f",
			"server/Dockerfile",
			".",
		]);
		assertImageArchiveComplete(output, `beecodeai-server:${context.buildId} (linux/${arch})`);
	}
}

/** 本地薄入口：只构建不带 /dl 的基础镜像；完整离线/在线镜像由 build-all 产出。 */
export async function buildBaseServerImage(context) {
	// 装配式镜像依赖宿主产物，薄入口也要先补齐。
	buildWebappDist(context, context.deployment ?? "prod");
	buildServerDist(context);
	const image = `beecodeai-server:${context.buildId}`;
	run("docker", [
		"build",
		"--target",
		"server",
		"--build-arg",
		`BEECODEAI_BUILD_ID=${context.buildId}`,
		"--build-arg",
		`BUN_VERSION=${bunVersion}`,
		"-f",
		"server/Dockerfile",
		"-t",
		image,
		".",
	]);
}

/**
 * 构建前的安卓签名预检：与真实 APK 构建共用 build-android 的 --check-signing 入口，
 * 缺配置时在 daemon/桌面编译之前失败，不复制一份变量清单。
 */
export function preflightAndroidSigning(deployment, env = process.env) {
	run(
		node,
		[
			join(repoRoot, "webapp/scripts/build-android.mjs"),
			"--check-signing",
			"--deployment",
			deployment,
		],
		{ env },
	);
}

/**
 * 构建 Android APK。
 *
 * edition=standard 是现有客户端（build-app / build-all 走这条，行为不变）；
 * edition=server 是内置服务端的手机服务端版，只在 deploy/build-app-server.mjs 里用，
 * 需要额外传入本地运行时资产目录（Termux 包、Pi 归档、Meilisearch 产物）。
 */
export function buildApp(context, deployment, options = {}) {
	const edition = options.edition ?? "standard";
	if (edition !== "standard" && edition !== "server") {
		throw new Error(`Unsupported Android edition: ${edition}`);
	}
	if (options.assetsDir && edition !== "server") {
		throw new Error("--assets-dir 只对手机服务端版有效");
	}
	const isServer = edition === "server";
	const output = join(context.buildDir, isServer ? "app-server" : "app");
	rmSync(output, { recursive: true, force: true });
	// 不传 --webapp-dist 时（薄入口单独跑）自己构建，保证入口可独立使用。
	const webappDist = options.webappDist ?? buildWebappDist(context, deployment);
	const args = [
		"--prefix",
		"webapp",
		"run",
		"build:android",
		"--",
		"--output",
		output,
		"--deployment",
		deployment,
	];
	if (isServer) args.push("--edition", "server");
	if (options.assetsDir) args.push("--assets-dir", options.assetsDir);
	args.push("--webapp-dist", webappDist);
	run(npm, args, {
		env: {
			...process.env,
			BEECODEAI_BUILD_ID: context.buildId,
			BEECODEAI_APP_ENV: deployment,
			BEECODEAI_ANDROID_VERSION_CODE: String(androidVersionCode(context.buildId)),
		},
	});
	const expected = [
		isServer ? "beecodeai-app-android-server.apk" : "beecodeai-app-android.apk",
	];
	const actual = readdirSync(output).sort();
	if (JSON.stringify(actual) !== JSON.stringify(expected)) {
		throw new Error(`Unexpected Android output: ${actual.join(", ")}`);
	}
	return join(output, expected[0]);
}

export function packageRuntimeTestBundle(context) {
	const sourceRoot = join(repoRoot, "deploy", "acceptance");
	const outputDir = join(context.buildDir, "acceptance");
	const stagingRoot = join(context.buildDir, ".acceptance-controller");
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
		const distOutput = join(context.distDir, "acceptance");
		rmSync(distOutput, { recursive: true, force: true });
		renameSync(outputDir, distOutput);
		return {
			bundlePath: join(distOutput, "beecodeai-runtime-test.tar.gz"),
			auditPath: join(distOutput, "beecodeai-runtime-test.audit.json"),
		};
	} finally {
		rmSync(stagingRoot, { recursive: true, force: true });
	}
}

export function buildRuntimeTestBundle(context) {
	return packageRuntimeTestBundle(context);
}
