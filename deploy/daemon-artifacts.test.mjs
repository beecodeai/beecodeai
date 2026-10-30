import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { ARTIFACT_FILE_NAME_PATTERN, packageDaemonArtifacts } from "./daemon-artifacts.mjs";

const BUILD_ID = "20261029095459-633d43f512f1";

/** build-desktop 的形态：只有 windows-x64 daemon + Setup + feed + nupkg。 */
test("metadata.files[].file 是 /dl 下的裸文件名", () => {
	const root = join("tmp", "daemon-artifacts");
	const rawDir = join(root, "raw");
	const feedDir = join(root, "feed");
	mkdirSync(rawDir, { recursive: true });
	mkdirSync(feedDir, { recursive: true });
	writeFileSync(join(rawDir, "beecodeai-windows-x64.exe"), "raw");
	const setupPath = join(root, "setup.exe");
	writeFileSync(setupPath, "setup");
	const nupkgName = "beecodeai-desktop-windows-x64-" + BUILD_ID + "-full.nupkg";
	writeFileSync(join(feedDir, nupkgName), "nupkg");
	writeFileSync(join(feedDir, "releases.windows.json"), JSON.stringify({ FileName: nupkgName }));

	const outputDir = join(root, "server-artifacts", BUILD_ID);
	const files = packageDaemonArtifacts({
		buildId: BUILD_ID,
		gitSha: "633d43f512f1",
		rawDir,
		outputDir,
		targets: ["windows-x64"],
		windowsDesktop: { setupPath, feedDir },
	}).files;

	assert.deepEqual(
		files.map((entry) => entry.file),
		[
			"beecodeai-windows-x64.exe",
			"beecodeai-setup-windows-x64.exe",
			"releases.windows.json",
			"beecodeai-desktop-windows-x64-" + BUILD_ID + "-full.nupkg",
		],
	);
	for (const entry of files) {
		assert.match(entry.file, ARTIFACT_FILE_NAME_PATTERN, entry.file);
		assert.equal(statSync(join(outputDir, entry.file)).size, entry.size, entry.file);
	}
	const feed = JSON.parse(readFileSync(join(outputDir, "releases.windows.json"), "utf8"));
	assert.ok(files.some((entry) => entry.file === feed.FileName));
	rmSync(root, { recursive: true, force: true });
});
