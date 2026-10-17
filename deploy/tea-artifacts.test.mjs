import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import {
	TEA_ASSETS,
	TEA_VERSION,
	assertTeaToolsComplete,
	downloadTeaArtifacts,
	teaToolMetadata,
} from "./tea-artifacts.mjs";

const root = mkdtempSync(join(tmpdir(), "tea-artifacts-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

test("pins tea 0.16.0 for all five daemon targets", () => {
	assert.equal(TEA_VERSION, "0.16.0");
	assert.deepEqual(Object.keys(TEA_ASSETS).sort(), [
		"linux-arm64",
		"linux-x64",
		"macos-arm64",
		"macos-x64",
		"windows-x64",
	]);
	for (const [target, asset] of Object.entries(TEA_ASSETS)) {
		assert.match(asset.sha256, /^[0-9a-f]{64}$/, target);
		assert.equal(teaToolMetadata(target).version, "0.16.0");
		assert.equal(teaToolMetadata(target).file, asset.file);
	}
});

test("downloads, sha256-verifies and reuses cached artifacts (fake fetch)", async () => {
	const bin = Buffer.from("fake-tea-binary\n");
	const digest = createHash("sha256").update(bin).digest("hex");
	const assets = {
		"linux-x64": { platform: "linux", arch: "x64", file: "tea-test-linux-x64", sha256: digest },
	};
	const calls = [];
	const fetchImpl = async (url) => {
		calls.push(url);
		return new Response(bin, { status: 200 });
	};
	const outputDir = join(root, "download-a");
	const first = await downloadTeaArtifacts({ outputDir, assets, fetchImpl });
	assert.equal(calls.length, 1);
	assert.equal(first[0].file, "tea-test-linux-x64");
	assert.equal(first[0].sha256, digest);
	assert.equal(first[0].size, bin.length);
	assert.ok(existsSync(join(outputDir, "tea-test-linux-x64")));
	const second = await downloadTeaArtifacts({ outputDir, assets, fetchImpl });
	assert.equal(calls.length, 1, "cached artifact must not be re-downloaded");
	assert.equal(second[0].sha256, digest);
});

test("rejects a downloaded artifact whose sha256 does not match", async () => {
	const assets = {
		"linux-x64": { platform: "linux", arch: "x64", file: "tea-test-bad", sha256: "0".repeat(64) },
	};
	const fetchImpl = async () => new Response(Buffer.from("not-the-expected-bytes"), { status: 200 });
	await assert.rejects(
		downloadTeaArtifacts({ outputDir: join(root, "download-b"), assets, fetchImpl }),
		/sha256 mismatch/,
	);
});

test("assertTeaToolsComplete requires every platform/arch", () => {
	const complete = Object.keys(TEA_ASSETS).map((target) => teaToolMetadata(target));
	assert.doesNotThrow(() => assertTeaToolsComplete(complete));
	assert.throws(() => assertTeaToolsComplete(complete.slice(1)), /missing tea tool/);
});
