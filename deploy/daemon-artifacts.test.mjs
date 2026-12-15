import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ARTIFACT_FILE_NAME_PATTERN, packageDaemonArtifacts } from "./daemon-artifacts.mjs";

const BUILD_ID = "20261029095459-633d43f512f1";

test("清单按下载名和存储对象名分别登记，并能逐件还原", async () => {
	const root = join("tmp", "daemon-artifacts");
	const rawDir = join(root, "raw");
	const feedDir = join(root, "feed");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(feedDir, { recursive: true });
	writeFileSync(join(rawDir, "beecodeai-windows-x64.exe"), Buffer.alloc(2 * 1024 * 1024, 7));
	const setupPath = join(root, "beecodeai-setup-windows-x64.exe");
	const setupBody = "setup-bytes-for-zip";
	writeFileSync(setupPath, setupBody);
	const nupkgName = "beecodeai-desktop-windows-x64-" + BUILD_ID + "-full.nupkg";
	writeFileSync(join(feedDir, nupkgName), "nupkg");
	writeFileSync(join(feedDir, "releases.windows.json"), JSON.stringify({ FileName: nupkgName }));

	const outputDir = join(root, "server-artifacts", BUILD_ID);
	const files = (await packageDaemonArtifacts({
		buildId: BUILD_ID,
		gitSha: "633d43f512f1",
		rawDir,
		outputDir,
		targets: ["windows-x64"],
		windowsDesktop: { setupPath, feedDir },
	})).files;

	assert.deepEqual(files.map((entry) => entry.file), [
		"beecodeai-windows-x64.exe",
		"beecodeai-setup-windows-x64.zip",
		"releases.windows.json",
		"beecodeai-desktop-windows-x64-" + BUILD_ID + "-full.nupkg",
	]);
	for (const entry of files) {
		assert.match(entry.file, ARTIFACT_FILE_NAME_PATTERN, entry.file);
		assert.match(entry.storedFile, ARTIFACT_FILE_NAME_PATTERN, entry.storedFile);
		assert.equal(statSync(join(outputDir, entry.storedFile)).size, entry.storedSize, entry.storedFile);
	}
	const daemon = files.find((entry) => entry.kind === "daemon");
	assert.equal(daemon.storedFile, daemon.file + ".zst");
	const restored = execFileSync("zstd", ["-dc", join(outputDir, daemon.storedFile)], { maxBuffer: 64 * 1024 * 1024 });
	assert.equal(createHash("sha256").update(restored).digest("hex"), daemon.sha256);
	const setup = files.find((entry) => entry.kind === "setup");
	assert.equal(setup.format, "zip");
	assert.equal(setup.storedFile, "beecodeai-setup-windows-x64.zip");
	const extracted = execFileSync("unzip", ["-p", join(outputDir, setup.storedFile), "beecodeai-setup-windows-x64.exe"], { maxBuffer: 64 * 1024 * 1024 });
	assert.equal(extracted.toString(), setupBody);
	const feed = JSON.parse(readFileSync(join(outputDir, "releases.windows.json"), "utf8"));
	assert.ok(files.some((entry) => entry.file === feed.FileName));
	rmSync(root, { recursive: true, force: true });
});