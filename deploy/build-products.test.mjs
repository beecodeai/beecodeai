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
import {
	packageDaemonArtifacts,
	packageRuntimeTestBundle,
} from "./build-products.mjs";

const testRoot = resolve("tmp/build-products-test");
after(() => rmSync(testRoot, { recursive: true, force: true }));

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

test("packages a daemon target with only the binary and installer in the archive", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });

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
			bunVersion: "1.4.0",
			platform: "linux",
			architecture: "x64",
			file: "beecodeai-linux-x64",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);
	writeFileSync(join(releaseDir, "install.sh"), "#!/bin/sh\n", { mode: 0o755 });

	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["linux-x64"],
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
	assert.deepEqual(entries, ["beecodeai", "install.sh"]);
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
		},
	]);
	assert.deepEqual(
		JSON.parse(readFileSync(join(outputDir, "metadata.json"), "utf8")),
		metadata,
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
			bunVersion: "1.4.0",
			platform: "darwin",
			architecture: "arm64",
			file: "beecodeai-darwin-arm64",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);
	writeFileSync(join(releaseDir, "install.sh"), "#!/bin/sh\n", { mode: 0o755 });

	const metadata = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["macos-arm64"],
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
	writeFileSync(join(releaseDir, "BeeCodeAI-Setup.exe"), "setup\n");
	writeFileSync(metafile, '{"inputs":{}}\n');
	writeFileSync(
		audit,
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.4.0",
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
				file: "BeeCodeAI-Setup.exe",
				sha256: sha256(join(releaseDir, "BeeCodeAI-Setup.exe")),
				fileSize: statSync(join(releaseDir, "BeeCodeAI-Setup.exe")).size,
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
	});
	assert.equal(existsSync(join(outputDir, "windows-x64.zip")), false);
	assert.deepEqual(readdirSync(outputDir).sort(), [
		"BeeCodeAI-Setup.exe",
		"beecodeai-windows-x64.exe",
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
			file: "BeeCodeAI-Setup.exe",
			format: "exe",
			sha256: sha256(join(releaseDir, "BeeCodeAI-Setup.exe")),
			size: statSync(join(releaseDir, "BeeCodeAI-Setup.exe")).size,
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
	assert.match(source, /export function buildDesktop\(context, deployment\)/);
	assert.match(source, /export function buildDaemonRaw\(/);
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
			bunVersion: "1.4.0",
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
	assert.equal(existsSync(join(outputDir, "BeeCodeAI-Setup.exe")), false);
});
