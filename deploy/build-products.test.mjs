import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";
import { packageDaemonArtifacts } from "./build-products.mjs";

const testRoot = resolve("tmp/build-products-test");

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
			bunVersion: "1.3.14",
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
});

test("packages Windows as a Setup-only archive with a separate daemon audit", () => {
	rmSync(testRoot, { recursive: true, force: true });
	const rawDir = join(testRoot, "raw");
	const outputDir = join(testRoot, "dist", "daemon");
	const releaseDir = join(testRoot, "release");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(releaseDir, { recursive: true });
	const binary = join(rawDir, "beecodeai-windows-x64.exe");
	const metafile = join(rawDir, "beecodeai-windows-x64.metafile.json");
	const audit = join(rawDir, "beecodeai-windows-x64.audit.json");
	writeFileSync(binary, "windows daemon\n");
	writeFileSync(metafile, '{"inputs":{}}\n');
	writeFileSync(
		audit,
		`${JSON.stringify({
			buildId: "20260818000000-123456789abc",
			gitSha: "123456789abcdef0123456789abcdef012345678",
			bunVersion: "1.3.14",
			platform: "windows",
			architecture: "x64",
			file: "beecodeai-windows-x64.exe",
			fileSize: statSync(binary).size,
			sha256: sha256(binary),
		})}\n`,
	);
	writeFileSync(join(releaseDir, "BeeCodeAI-Setup.exe"), "setup\n");

	const manifest = packageDaemonArtifacts({
		buildId: "20260818000000-123456789abc",
		gitSha: "123456789abcdef0123456789abcdef012345678",
		rawDir,
		outputDir,
		releaseDir,
		targets: ["windows-x64"],
		runtimeManifest: { claude: { deliveryLevel: "required" } },
	});
	const archive = join(outputDir, "windows-x64.zip");
	const entries = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" })
		.trim()
		.split("\n");
	assert.deepEqual(entries, ["BeeCodeAI-Setup.exe"]);
	assert.deepEqual(manifest.targets[0].artifacts.map((artifact) => artifact.file), ["BeeCodeAI-Setup.exe"]);
});
