import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	existsSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { gunzipSync } from "node:zlib";
import {
	assertCleanReleaseBuild,
	assertLinuxHostToolchain,
	assertMacosHostToolchain,
	buildLinuxHosts,
	LINUX_HOST_TARGETS,
	MACOS_HOST_TARGETS,
	packageDaemonArtifacts,
	packageRuntimeTestBundle,
	readWorkingTreeStatus,
	resolveMacosZig,
	saveServerImage,
} from "./build-products.mjs";

const testRoot = resolve("tmp/build-products-test");
after(() => rmSync(testRoot, { recursive: true, force: true }));

test("release builds refuse a dirty working tree", () => {
	assert.doesNotThrow(() => assertCleanReleaseBuild(""));
	assert.doesNotThrow(() => assertCleanReleaseBuild("  \n"));
	assert.throws(
		() => assertCleanReleaseBuild(" M deploy/enterprise/install.ps1\n"),
		/干净的提交/,
	);
});

test("working tree status includes untracked files and excludes ignored ones", () => {
	const root = join(testRoot, "working-tree-status");
	rmSync(root, { recursive: true, force: true });
	mkdirSync(join(root, "server", "drizzle"), { recursive: true });
	writeFileSync(join(root, ".gitignore"), "dist/\n");
	writeFileSync(join(root, "tracked.txt"), "one\n");
	writeFileSync(join(root, "server", "drizzle", "0000_init.sql"), "-- init\n");
	execFileSync("git", ["init", "-q"], { cwd: root });
	execFileSync("git", ["add", "."], { cwd: root });
	execFileSync(
		"git",
		["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "-qm", "init"],
		{ cwd: root },
	);

	assert.equal(readWorkingTreeStatus(root), "");

	mkdirSync(join(root, "dist"));
	writeFileSync(join(root, "dist", "out.js"), "ignored\n");
	assert.equal(readWorkingTreeStatus(root), "");

	writeFileSync(join(root, "server", "drizzle", "9999_probe.sql"), "-- probe\n");
	assert.match(readWorkingTreeStatus(root), /9999_probe\.sql/);
	rmSync(join(root, "server", "drizzle", "9999_probe.sql"));

	writeFileSync(join(root, "tracked.txt"), "two\n");
	assert.match(readWorkingTreeStatus(root), /tracked\.txt/);

	assert.equal(readWorkingTreeStatus(join(root, "missing-directory")), "");
});

test("clean release guard is scoped to release entrypoints", () => {
	const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");
	for (const name of ["build-all.mjs", "build-desktop.mjs"]) {
		assert.match(read(name), /prepareBuild\(\{ requireClean:/, `${name} 应要求干净工作区`);
	}
	for (const name of ["build-daemon.mjs", "build-app.mjs", "build-server.mjs"]) {
		assert.doesNotMatch(read(name), /requireClean/, `${name} 本地构建不应要求干净工作区`);
	}
});

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("packages a Linux target with the daemon and the host in one archive", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	const hostDir = join(testRoot, "hosts");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	mkdirSync(hostDir, { recursive: true });

	const binary = join(rawDir, "beecodeai-linux-x64");
	const metafile = join(rawDir, "beecodeai-linux-x64.metafile.json");
	const audit = join(rawDir, "beecodeai-linux-x64.audit.json");
	writeFileSync(binary, "#!/bin/sh\necho test\n", { mode: 0o755 });
	writeFileSync(metafile, '{"inputs":{}}\n');
	writeFileSync(
		audit,
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "linux",
			architecture: "x64",
			file: "beecodeai-linux-x64",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);

	const hostBinary = join(hostDir, "beecodeai-desktop");
	writeFileSync(hostBinary, "linux host\n", { mode: 0o755 });
	const hostAudit = {
		buildId: "20260818000000-123456789abc",
		arch: "x64",
		file: "beecodeai-desktop",
		sha256: sha256(hostBinary),
		size: statSync(hostBinary).size,
	};

	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["linux-x64"],
		desktopByTarget: { "linux-x64": { binaryPath: hostBinary, audit: hostAudit } },
		createdAt: 1789000000000,
	});

	assert.deepEqual(readdirSync(outputDir).sort(), [
		"beecodeai-linux-x64.tar.gz",
		"metadata.json",
	]);
	const archive = join(outputDir, "beecodeai-linux-x64.tar.gz");
	const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
		.trim()
		.split("\n")
		.sort();
	assert.deepEqual(entries, ["beecodeai", "beecodeai-desktop"]);
	assert.equal(metadata.schemaVersion, 1);
	assert.equal(metadata.buildId, "20260818000000-123456789abc");
	assert.equal(metadata.gitSha, "123456789abcdef0123456789abcdef012345678");
	assert.equal(metadata.createdAt, 1789000000000);
	assert.deepEqual(metadata.apps, []);
	assert.deepEqual(metadata.targets, [
		{
			target: "linux-x64",
			platform: "linux",
			arch: "x64",
			file: "beecodeai-linux-x64.tar.gz",
			format: "tar.gz",
			sha256: sha256(archive),
			size: statSync(archive).size,
			desktop: {
				file: "beecodeai-desktop",
				sha256: hostAudit.sha256,
				size: hostAudit.size,
				buildId: hostAudit.buildId,
				arch: "x64",
			},
		},
	]);
	assert.deepEqual(
		JSON.parse(readFileSync(join(outputDir, "metadata.json"), "utf8")),
		metadata,
	);
});

test("rejects a Linux target without the beecodeai-desktop host artifact", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-linux-arm64");
	writeFileSync(binary, "linux daemon\n");
	writeFileSync(
		join(rawDir, "beecodeai-linux-arm64.audit.json"),
		JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "linux",
			architecture: "arm64",
			file: "beecodeai-linux-arm64",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		}),
	);
	assert.throws(
		() =>
			packageDaemonArtifacts({
				buildId: "20260818000000-123456789abc",
				gitSha: "123456789abcdef0123456789abcdef012345678",
				rawDir,
				outputDir,
				releaseDir,
				targets: ["linux-arm64"],
				createdAt: 1789000000000,
			}),
		/Host target linux-arm64 requires a beecodeai-desktop host artifact/,
	);
});

test("publishes canonical macOS facts in metadata.json", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-darwin-arm64");
	writeFileSync(binary, "mac daemon\n", { mode: 0o755 });
	writeFileSync(join(rawDir, "beecodeai-darwin-arm64.metafile.json"), '{"inputs":{}}\n');
	writeFileSync(
		join(rawDir, "beecodeai-darwin-arm64.audit.json"),
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "darwin",
			architecture: "arm64",
			file: "beecodeai-darwin-arm64",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);

	const hostBinary = join(testRoot, "macos-host-beecodeai-desktop");
	writeFileSync(hostBinary, "mac host\n", { mode: 0o755 });
	const hostAudit = {
		buildId: "20260818000000-123456789abc",
		arch: "arm64",
		file: "beecodeai-desktop",
		sha256: sha256(hostBinary),
		size: statSync(hostBinary).size,
	};

	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["macos-arm64"],
		desktopByTarget: { "macos-arm64": { binaryPath: hostBinary, audit: hostAudit } },
		createdAt: 1789000000000,
	});

	assert.deepEqual(readdirSync(outputDir).sort(), [
		"beecodeai-macos-arm64.zip",
		"metadata.json",
	]);
	assert.equal(metadata.targets[0].target, "macos-arm64");
	assert.equal(metadata.targets[0].platform, "macos");
	assert.equal(metadata.targets[0].arch, "arm64");
	assert.equal(metadata.targets[0].file, "beecodeai-macos-arm64.zip");
	assert.equal(metadata.targets[0].format, "zip");
	const archive = join(outputDir, "beecodeai-macos-arm64.zip");
	const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
		.trim()
		.split("\n")
		.sort();
	assert.deepEqual(entries, ["beecodeai", "beecodeai-desktop"]);
	assert.deepEqual(metadata.targets[0].desktop, {
		file: "beecodeai-desktop",
		sha256: hostAudit.sha256,
		size: hostAudit.size,
		buildId: hostAudit.buildId,
		arch: "arm64",
	});
});

test("publishes Windows as a raw daemon exe plus Setup and validates the desktop audit", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-windows-x64.exe");
	const metafile = join(rawDir, "beecodeai-windows-x64.metafile.json");
	const audit = join(rawDir, "beecodeai-windows-x64.audit.json");
	const desktop = join(rawDir, "beecodeai-desktop-windows-x64.exe");
	const desktopAudit = join(rawDir, "beecodeai-desktop-windows-x64.audit.json");
	writeFileSync(binary, "windows daemon\n");
	writeFileSync(desktop, "windows desktop\n");
	writeFileSync(join(releaseDir, "beecodeai-windows-x64-setup.exe"), "setup\n");
	const feedDir = join(rawDir, "desktop-feed");
	mkdirSync(feedDir, { recursive: true });
	const nupkgName = "BeeCodeAI-Desktop-v7-1.20261018.112352-full.nupkg";
	writeFileSync(join(feedDir, "releases.win.json"), '{"Assets":[]}\n');
	writeFileSync(join(feedDir, nupkgName), "nupkg\n");
	writeFileSync(metafile, '{"inputs":{}}\n');
	writeFileSync(
		audit,
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "windows",
			architecture: "x64",
			file: "beecodeai-windows-x64.exe",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);
	writeFileSync(
		desktopAudit,
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			daemon: {
				file: "beecodeai.exe",
				sha256: sha256(binary),
				fileSize: statSync(binary).size,
			},
			desktop: {
				file: "beecodeai-desktop.exe",
				sha256: sha256(desktop),
				fileSize: statSync(desktop).size,
			},
			setup: {
				file: "beecodeai-windows-x64-setup.exe",
				sha256: sha256(join(releaseDir, "beecodeai-windows-x64-setup.exe")),
				fileSize: statSync(join(releaseDir, "beecodeai-windows-x64-setup.exe")).size,
			},
			deployment: "v7",
			packId: "BeeCodeAI-Desktop-v7",
			packVersion: "1.20261018.112352",
			vpkVersion: "1.3.39-g8d2844f",
			feed: {
				channel: "win",
				files: [
					{
						file: "releases.win.json",
						sha256: sha256(join(feedDir, "releases.win.json")),
						size: statSync(join(feedDir, "releases.win.json")).size,
					},
					{
						file: nupkgName,
						sha256: sha256(join(feedDir, nupkgName)),
						size: statSync(join(feedDir, nupkgName)).size,
					},
				],
			},
		})}\n`,
	);
	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["windows-x64"],
		createdAt: 1789000000000,
		windowsDesktopPath: desktop,
		windowsDesktopAuditPath: desktopAudit,
		windowsDesktopFeedDir: feedDir,
	});
	assert.equal(existsSync(join(outputDir, "windows-x64.zip")), false);
	assert.deepEqual(readdirSync(outputDir).sort(), [
		"beecodeai-windows-x64-setup.exe",
		"beecodeai-windows-x64.exe",
		"desktop-feed",
		"metadata.json",
	]);
	// The daemon entry comes first so downstream consumers get a stable order;
	// hostSync resolves it by target name, never by array position.
	assert.deepEqual(metadata.targets, [
		{
			target: "windows-x64",
			platform: "windows",
			arch: "x64",
			file: "beecodeai-windows-x64.exe",
			format: "raw",
			sha256: sha256(binary),
			size: statSync(binary).size,
		},
		{
			target: "windows-x64-setup",
			platform: "windows",
			arch: "x64",
			file: "beecodeai-windows-x64-setup.exe",
			displayName: "艺爪编程安装程序-20260818000000-123456789abc.exe",
			format: "exe",
			sha256: sha256(join(releaseDir, "beecodeai-windows-x64-setup.exe")),
			size: statSync(join(releaseDir, "beecodeai-windows-x64-setup.exe")).size,
			deployment: "v7",
			packId: "BeeCodeAI-Desktop-v7",
			packVersion: "1.20261018.112352",
			vpkVersion: "1.3.39-g8d2844f",
			feed: {
				channel: "win",
				files: [
					{
						file: "releases.win.json",
						sha256: sha256(join(feedDir, "releases.win.json")),
						size: statSync(join(feedDir, "releases.win.json")).size,
					},
					{
						file: nupkgName,
						sha256: sha256(join(feedDir, nupkgName)),
						size: statSync(join(feedDir, nupkgName)).size,
					},
				],
			},
		},
	]);
});

test("builds the Windows Desktop from the Daemon subproject", () => {
	const source = readFileSync(resolve("deploy/build-products.mjs"), "utf8");
	assert.match(source, /const args = \[\s*"run",\s*"--cwd",\s*"daemon",\s*"build:production"/);
	assert.match(source, /run\("bun", args/);
	assert.doesNotMatch(source, /"--prefix",\s*"daemon"/);
	assert.match(source, /daemon\/desktop\/scripts\/build-windows\.mjs/);
	assert.match(source, /const node = process\.platform === "win32" \? "node\.exe" : "node"/);
	assert.match(source, /run\(node, \[\s*"daemon\/desktop\/scripts\/build-windows\.mjs"/);
	assert.match(
		source,
		/"daemon",\s*"desktop",\s*"src-tauri",\s*"target",\s*"x86_64-pc-windows-msvc"/,
	);
	assert.doesNotMatch(source, /"desktop\/scripts\/build-windows\.mjs"/);
	assert.match(
		source,
		/build-windows\.mjs",[\s\S]*?context\.buildId,[\s\S]*?"--deployment",[\s\S]*?deployment,/,
	);
	assert.match(source, /audit\.deployment !== deployment/);
	assert.match(source, /export async function buildDesktop\(context, deployment\)/);
	assert.match(source, /export function buildDaemonRaw\(/);
});

test("maps Linux host targets to cargo-zigbuild triples and builds them headless", () => {
	assert.deepEqual(LINUX_HOST_TARGETS["linux-x64"], {
		triple: "x86_64-unknown-linux-gnu",
		arch: "x64",
	});
	assert.deepEqual(LINUX_HOST_TARGETS["linux-arm64"], {
		triple: "aarch64-unknown-linux-gnu",
		arch: "arm64",
	});
	const source = readFileSync(resolve("deploy/build-products.mjs"), "utf8");
	assert.match(source, /export function buildLinuxHosts\(/);
	assert.match(source, /"zigbuild"/);
	assert.match(source, /"--release"/);
	assert.match(source, /"--no-default-features"/);
	assert.match(source, /BEECODEAI_BUILD_ID: context\.buildId/);
	assert.match(source, /"--build-id"/);
	assert.match(source, /spawnSync\("file", \["-b"/);
	assert.match(source, /spawnSync\("readelf", \["-h"/);
});

function toolchainSpawn({ missing = new Set() } = {}) {
	return (command, args) => {
		if (command === "cargo-zigbuild")
			return missing.has("cargo-zigbuild")
				? { error: new Error("not found") }
				: { status: 0 };
		if (command === "zig")
			return missing.has("zig") ? { error: new Error("not found") } : { status: 0 };
		if (command === "rustup" && args[0] === "target")
			return {
				status: 0,
				stdout: missing.has("target")
					? ""
					: "x86_64-unknown-linux-gnu\naarch64-unknown-linux-gnu\n",
			};
		return { error: new Error(`unexpected command: ${command}`) };
	};
}

test("fails clearly when a Linux host toolchain prerequisite is missing", () => {
	assert.throws(
		() =>
			assertLinuxHostToolchain(
				["linux-x64"],
				toolchainSpawn({ missing: new Set(["cargo-zigbuild"]) }),
			),
		/cargo-zigbuild/,
	);
	assert.throws(
		() => assertLinuxHostToolchain(["linux-x64"], toolchainSpawn({ missing: new Set(["zig"]) })),
		/zig/,
	);
	assert.throws(
		() =>
			assertLinuxHostToolchain(
				["linux-arm64"],
				toolchainSpawn({ missing: new Set(["target"]) }),
			),
		/rust target aarch64-unknown-linux-gnu/,
	);
	assert.doesNotThrow(() =>
		assertLinuxHostToolchain(["linux-x64", "linux-arm64"], toolchainSpawn()),
	);
});

test("maps macOS host targets and requires zig 0.15.x", () => {
	assert.deepEqual(MACOS_HOST_TARGETS["macos-arm64"], {
		triple: "aarch64-apple-darwin",
		arch: "arm64",
	});
	const source = readFileSync(resolve("deploy/build-products.mjs"), "utf8");
	assert.match(source, /export function buildMacHosts\(/);
	assert.match(source, /MACOSX_DEPLOYMENT_TARGET: MACOS_DEPLOYMENT_TARGET/);
	assert.match(source, /CARGO_ZIGBUILD_ZIG_COMMAND: zig/);

	const macSpawn =
		({ zigVersion = "0.15.1", missing = new Set() } = {}) =>
		(command, args) => {
			if (command === "cargo-zigbuild")
				return missing.has("cargo-zigbuild") ? { error: new Error("nf") } : { status: 0 };
			if (command === "zig" || command === "/opt/zig")
				return { status: 0, stdout: zigVersion + "\n" };
			if (command === "which") return { status: 0, stdout: "/opt/zig\n" };
			if (command === "rustup" && args[0] === "target")
				return {
					status: 0,
					stdout: missing.has("target") ? "" : "aarch64-apple-darwin\n",
				};
			return { error: new Error("unexpected command: " + command) };
		};
	assert.doesNotThrow(() => assertMacosHostToolchain(["macos-arm64"], macSpawn()));
	assert.throws(
		() => assertMacosHostToolchain(["macos-arm64"], macSpawn({ zigVersion: "0.17.0" })),
		/zig 0\.15\.x/,
	);
	assert.throws(
		() => assertMacosHostToolchain(["macos-arm64"], macSpawn({ missing: new Set(["target"]) })),
		/rust target aarch64-apple-darwin/,
	);
});

test("resolveMacosZig prefers BEECODEAI_ZIG over CARGO_ZIGBUILD_ZIG_COMMAND", () => {
	const previousZig = process.env.BEECODEAI_ZIG;
	const previousCargo = process.env.CARGO_ZIGBUILD_ZIG_COMMAND;
	process.env.BEECODEAI_ZIG = "/opt/zig-explicit";
	process.env.CARGO_ZIGBUILD_ZIG_COMMAND = "/opt/zig-cargo";
	try {
		assert.equal(
			resolveMacosZig(() => ({ status: 0, stdout: "" })),
			"/opt/zig-explicit",
		);
	} finally {
		if (previousZig === undefined) delete process.env.BEECODEAI_ZIG;
		else process.env.BEECODEAI_ZIG = previousZig;
		if (previousCargo === undefined) delete process.env.CARGO_ZIGBUILD_ZIG_COMMAND;
		else process.env.CARGO_ZIGBUILD_ZIG_COMMAND = previousCargo;
	}
});

test("buildLinuxHosts is a no-op when no Linux target is selected", () => {
	assert.deepEqual(buildLinuxHosts({ buildId: "20260818000000-123456789abc" }, []), {});
	assert.deepEqual(
		buildLinuxHosts({ buildId: "20260818000000-123456789abc" }, [
			"windows-x64",
			"macos-arm64",
		]),
		{},
	);
});

test("packages one self-contained controller-side Runtime test bundle", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const distDir = join(testRoot, "dist");
	mkdirSync(distDir, { recursive: true });

	const result = packageRuntimeTestBundle({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		distDir,
	});

	assert.deepEqual(readdirSync(join(distDir, "acceptance")).sort(), [
		"beecodeai-runtime-test.audit.json",
		"beecodeai-runtime-test.tar.gz",
	]);
	const entries = execFileSync("tar", ["-tzf", result.bundlePath], {
		encoding: "utf8",
	})
		.trim()
		.split("\n");
	assert.ok(entries.includes("./bin/beecodeai-runtime-test.mjs"));
	assert.ok(entries.includes("./bin/generate-provider-configs.mjs"));
	assert.ok(entries.includes("./node_modules/ws/package.json"));
	assert.ok(entries.includes("./build-info.json"));
	const audit = JSON.parse(readFileSync(result.auditPath, "utf8"));
	assert.deepEqual(audit, {
		schemaVersion: 1,
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		entry: "bin/beecodeai-runtime-test.mjs",
		file: "beecodeai-runtime-test.tar.gz",
		sha256: sha256(result.bundlePath),
		size: statSync(result.bundlePath).size,
	});
	const extracted = join(testRoot, "extracted");
	mkdirSync(extracted, { recursive: true });
	execFileSync("tar", ["-xzf", result.bundlePath, "-C", extracted]);
	const entry = join(extracted, "bin", "beecodeai-runtime-test.mjs");
	const providerConfigGenerator = join(extracted, "bin", "generate-provider-configs.mjs");
	assert.equal(statSync(entry).mode & 0o111, 0o111);
	assert.equal(statSync(providerConfigGenerator).mode & 0o111, 0o111);
	const smoke = spawnSync(entry, [], { cwd: extracted, encoding: "utf8" });
	assert.equal(smoke.status, 2);
	assert.match(smoke.stderr, /Usage: beecodeai-runtime-test/);
});

test("publishes Windows raw-only when no Setup artifact exists", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-windows-x64.exe");
	writeFileSync(binary, "windows daemon\n");
	writeFileSync(
		join(rawDir, "beecodeai-windows-x64.audit.json"),
		JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "windows",
			architecture: "x64",
			file: "beecodeai-windows-x64.exe",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		}),
	);
	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["windows-x64"],
		createdAt: 1789000000000,
	});
	assert.deepEqual(metadata.targets.map((entry) => entry.target), ["windows-x64"]);
	assert.equal(existsSync(join(outputDir, "beecodeai-windows-x64-setup.exe")), false);
});

test("skips Windows Setup even when a stale Setup exists in releaseDir", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-windows-x64.exe");
	writeFileSync(binary, "windows daemon\n");
	writeFileSync(join(releaseDir, "beecodeai-windows-x64-setup.exe"), "stale setup\n");
	writeFileSync(
		join(rawDir, "beecodeai-windows-x64.audit.json"),
		JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.2",
			platform: "windows",
			architecture: "x64",
			file: "beecodeai-windows-x64.exe",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		}),
	);
	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["windows-x64"],
		skipWindowsSetup: true,
		createdAt: 1789000000000,
	});
	assert.deepEqual(metadata.targets.map((entry) => entry.target), ["windows-x64"]);
	assert.equal(existsSync(join(outputDir, "beecodeai-windows-x64-setup.exe")), false);
});

function makeImageArchive(archivePath, { manifest, blobs }) {
	const dir = join(testRoot, "image-src-" + Math.random().toString(36).slice(2));
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
	for (const blob of blobs) {
		const blobPath = join(dir, blob);
		mkdirSync(join(blobPath, ".."), { recursive: true });
		writeFileSync(blobPath, blob + "\n");
	}
	const result = spawnSync("tar", ["-cf", archivePath, "manifest.json", ...blobs], {
		cwd: dir,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
}

test("saveServerImage exports via buildx, gzips, and removes the intermediate archive", async () => {
	rmSync(testRoot, { recursive: true, force: true });
	mkdirSync(testRoot, { recursive: true });
	const output = join(testRoot, "server.docker");
	const spawn = (_command, args) => {
		assert.equal(args[0], "buildx");
		const destArg = args.find((arg) => String(arg).startsWith("type=docker,dest="));
		const dest = String(destArg).slice("type=docker,dest=".length);
		makeImageArchive(dest, {
			manifest: [
				{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1"] },
			],
			blobs: ["blobs/sha256/config", "blobs/sha256/layer1"],
		});
		return { status: 0 };
	};
	await saveServerImage("beecodeai-server:20260818000000-123456789abc", output, {
		spawn,
	});
	const extractedTar = join(testRoot, "extracted.tar");
	writeFileSync(extractedTar, gunzipSync(readFileSync(output)));
	const listed = spawnSync("tar", ["-tf", extractedTar], { encoding: "utf8" });
	assert.equal(listed.status, 0, listed.stderr);
	assert.match(listed.stdout, /manifest\.json/);
	assert.match(listed.stdout, /blobs\/sha256\/layer1/);
	assert.equal(existsSync(output + ".tar"), false);
});

test("saveServerImage rejects an incomplete buildx archive and leaves no artifact", async () => {
	rmSync(testRoot, { recursive: true, force: true });
	mkdirSync(testRoot, { recursive: true });
	const output = join(testRoot, "server-incomplete.docker");
	const spawn = (_command, args) => {
		const destArg = args.find((arg) => String(arg).startsWith("type=docker,dest="));
		const dest = String(destArg).slice("type=docker,dest=".length);
		makeImageArchive(dest, {
			manifest: [
				{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1"] },
			],
			blobs: [],
		});
		return { status: 0 };
	};
	await assert.rejects(
		() => saveServerImage("example/image:tag", output, { spawn }),
		/is incomplete/,
	);
	assert.equal(existsSync(output), false);
	assert.equal(existsSync(output + ".tar"), false);
});
