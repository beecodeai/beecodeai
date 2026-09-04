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

	const manifest = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["linux-x64"],
		runtimeManifest: { claude: { deliveryLevel: "required" } },
	});

	assert.deepEqual(readdirSync(outputDir).sort(), [
		"audit.json",
		"linux-x64.tar.gz",
		"manifest.json",
		"metafile",
	]);
	const archive = join(outputDir, "linux-x64.tar.gz");
	const entries = execFileSync("tar", ["-tzf", archive], { encoding: "utf8" })
		.trim()
		.split("\n")
		.sort();
	assert.deepEqual(entries, ["beecodeai", "install.sh"]);
	assert.equal(manifest.targets.length, 1);
	assert.equal(manifest.targets[0].bundle.file, "linux-x64.tar.gz");
	assert.equal(manifest.targets[0].bundle.sha256, sha256(archive));
	assert.equal(manifest.targets[0].binary.file, "beecodeai");
	assert.equal(manifest.targets[0].binary.sha256, sha256(binary));
	const packagedAudit = JSON.parse(readFileSync(join(outputDir, "audit.json"), "utf8"));
	assert.equal(packagedAudit.targets[0].platform, "linux");
	assert.equal(packagedAudit.targets[0].architecture, "x64");
});

test("publishes canonical macOS facts while preserving the raw build audit only at source", () => {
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

	packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["macos-arm64"],
		runtimeManifest: { claude: { deliveryLevel: "required" } },
	});

	const audit = JSON.parse(readFileSync(join(outputDir, "audit.json"), "utf8"));
	assert.equal(audit.targets[0].target, "macos-arm64");
	assert.equal(audit.targets[0].platform, "macos");
	assert.equal(audit.targets[0].architecture, "arm64");
});

test("publishes Windows as one Setup executable with daemon and desktop audit records", () => {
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
	const manifest = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["windows-x64"],
		runtimeManifest: { claude: { deliveryLevel: "required" } },
		windowsDesktopPath: desktop,
		windowsDesktopAuditPath: desktopAudit,
	});
	assert.equal(existsSync(join(outputDir, "windows-x64.zip")), false);
	assert.deepEqual(manifest.targets[0].setup, {
		file: "BeeCodeAI-Setup.exe",
		sha256: sha256(join(releaseDir, "BeeCodeAI-Setup.exe")),
		size: statSync(join(releaseDir, "BeeCodeAI-Setup.exe")).size,
	});
	assert.deepEqual(manifest.targets[0].desktop, {
		file: "beecodeai-desktop.exe",
		sha256: sha256(desktop),
		size: statSync(desktop).size,
	});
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
		/"daemon", "desktop", "src-tauri", "target", "x86_64-pc-windows-msvc"/,
	);
	assert.doesNotMatch(source, /"desktop\/scripts\/build-windows\.mjs"/);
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
