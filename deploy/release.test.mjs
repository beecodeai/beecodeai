import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { releaseEnterprise } from "./release.mjs";

const testRoot = resolve("tmp/release-test");
after(() => rmSync(testRoot, { recursive: true, force: true }));

const buildId = "20260917120000-abcdef012345";
const gitSha = "abcdef0123456789abcdef0123456789abcdef01";

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function write(path, content) {
	mkdirSync(resolve(path, ".."), { recursive: true });
	writeFileSync(path, content);
}

function targetFixtures() {
	return [
		{ target: "linux-x64", platform: "linux", arch: "x64", file: "beecodeai-linux-x64.tar.gz", format: "tar.gz" },
		{ target: "linux-arm64", platform: "linux", arch: "arm64", file: "beecodeai-linux-arm64.tar.gz", format: "tar.gz" },
		{ target: "macos-x64", platform: "macos", arch: "x64", file: "beecodeai-macos-x64.zip", format: "zip" },
		{ target: "macos-arm64", platform: "macos", arch: "arm64", file: "beecodeai-macos-arm64.zip", format: "zip" },
		{ target: "windows-x64", platform: "windows", arch: "x64", file: "beecodeai-windows-x64.exe", format: "raw" },
		{ target: "windows-x64-setup", platform: "windows", arch: "x64", file: "BeeCodeAI-Setup.exe", format: "exe" },
	];
}

function createDist(root) {
	const distDir = join(root, "dist");
	write(join(distDir, "build-info.json"), JSON.stringify({ buildId }) + "\n");
	write(join(distDir, "server.docker"), "server-image\n");
	const daemonDir = join(distDir, "daemon");
	mkdirSync(daemonDir, { recursive: true });
	const targets = targetFixtures().map((entry) => {
		const filePath = join(daemonDir, entry.file);
		writeFileSync(filePath, "content:" + entry.target + "\n");
		return {
			...entry,
			sha256: sha256(filePath),
			size: statSync(filePath).size,
		};
	});
	write(
		join(daemonDir, "metadata.json"),
		JSON.stringify(
			{
				schemaVersion: 1,
				buildId,
				gitSha,
				createdAt: 1789000000000,
				targets,
				apps: [],
			},
			null,
			2,
		) + "\n",
	);
	write(join(distDir, "app", "prod.apk"), "prod-apk\n");
	write(join(distDir, "app", "dev.apk"), "dev-apk\n");
	return distDir;
}

function createEnterpriseSources(root) {
	write(join(root, "deploy", "enterprise", "deploy.sh"), "#!/usr/bin/env bash\necho deploy\n");
	write(join(root, "deploy", "enterprise", "install.sh"), "#!/usr/bin/env bash\necho install\n");
	write(join(root, "deploy", "enterprise", "install.ps1"), "Write-Host install\n");
	write(join(root, "docs", "enterprise-runbook.md"), "# RUNBOOK\n");
	write(join(root, "deploy", "enterprise", "git", "install-git.sh"), "#!/usr/bin/env bash\necho git-install\n");
	write(join(root, "deploy", "enterprise", "git", "README.md"), "# GIT README\n");
}

function fakeWriteImage(image, output) {
	writeFileSync(output, "docker-image:" + image + "\n");
}

function prepare() {
	rmSync(testRoot, { recursive: true, force: true });
	createEnterpriseSources(testRoot);
	return createDist(testRoot);
}

test("assembles the enterprise offline bundle and passes sha256sum -c", () => {
	const distDir = prepare();
	const result = releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} });
	assert.equal(result.buildId, buildId);
	assert.equal(
		result.directory,
		join(distDir, "enterprise", "beecodeai-enterprise-" + buildId),
	);

	const bundle = result.directory;
	assert.deepEqual(readdirSync(bundle).sort(), [
		"RUNBOOK.md",
		"SHA256SUMS",
		"deploy.sh",
		"git",
		"images",
		"server-artifacts",
		"server.docker",
	]);
	assert.equal(
		readFileSync(join(bundle, "deploy.sh"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "deploy.sh"), "utf8"),
	);
	assert.equal(
		readFileSync(join(bundle, "images", "postgres17.docker"), "utf8"),
		"docker-image:postgres:17.11-bookworm\n",
	);
	assert.equal(
		readFileSync(join(bundle, "images", "meilisearch.docker"), "utf8"),
		"docker-image:getmeili/meilisearch:v1.53.1\n",
	);
	assert.equal(
		readFileSync(join(bundle, "git", "install-git.sh"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "git", "install-git.sh"), "utf8"),
	);
	assert.equal(
		readFileSync(join(bundle, "git", "README.md"), "utf8"),
		"# GIT README\n",
	);
	assert.equal(
		readFileSync(join(bundle, "git", "images", "gitea-1.27.3.docker"), "utf8"),
		"docker-image:gitea/gitea:1.27.3\n",
	);
	assert.equal(
		readFileSync(join(bundle, "git", "images", "act_runner-0.6.1.docker"), "utf8"),
		"docker-image:gitea/act_runner:0.6.1\n",
	);
	assert.equal(
		readFileSync(join(bundle, "git", "images", "node-24-bookworm-slim.docker"), "utf8"),
		"docker-image:node:24-bookworm-slim\n",
	);

	const artifacts = join(bundle, "server-artifacts", buildId);
	assert.deepEqual(readdirSync(artifacts).sort(), [
		"BeeCodeAI-Setup.exe",
		"BeeCodeAI-dev-" + buildId + ".apk",
		"BeeCodeAI-prod-" + buildId + ".apk",
		"beecodeai-linux-arm64.tar.gz",
		"beecodeai-linux-x64.tar.gz",
		"beecodeai-macos-arm64.zip",
		"beecodeai-macos-x64.zip",
		"beecodeai-windows-x64.exe",
		"install.ps1",
		"install.sh",
		"metadata.json",
	]);
	const metadata = JSON.parse(readFileSync(join(artifacts, "metadata.json"), "utf8"));
	assert.equal(metadata.schemaVersion, 1);
	assert.equal(metadata.buildId, buildId);
	assert.equal(metadata.gitSha, gitSha);
	assert.equal(metadata.createdAt, 1789000000000);
	assert.deepEqual(
		metadata.targets,
		JSON.parse(readFileSync(join(distDir, "daemon", "metadata.json"), "utf8")).targets,
	);
	assert.deepEqual(metadata.apps, [
		{
			name: "prod",
			file: "BeeCodeAI-prod-" + buildId + ".apk",
			sha256: sha256(join(distDir, "app", "prod.apk")),
			size: statSync(join(distDir, "app", "prod.apk")).size,
		},
		{
			name: "dev",
			file: "BeeCodeAI-dev-" + buildId + ".apk",
			sha256: sha256(join(distDir, "app", "dev.apk")),
			size: statSync(join(distDir, "app", "dev.apk")).size,
		},
	]);
	assert.equal(
		readFileSync(join(artifacts, "install.sh"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "install.sh"), "utf8"),
	);
	assert.equal(
		readFileSync(join(artifacts, "install.ps1"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "install.ps1"), "utf8"),
	);

	const lines = readFileSync(join(bundle, "SHA256SUMS"), "utf8").trim().split("\n");
	assert.ok(lines.length >= 9);
	for (const line of lines) {
		const separator = line.indexOf("  ");
		const hash = line.slice(0, separator);
		const rel = line.slice(separator + 2);
		assert.equal(hash, sha256(join(bundle, rel)), "SHA256SUMS mismatch: " + rel);
	}
	const check = spawnSync("sha256sum", ["-c", "SHA256SUMS"], {
		cwd: bundle,
		encoding: "utf8",
	});
	assert.equal(check.status, 0, check.stderr || check.stdout);
	assert.doesNotMatch(check.stdout, /FAILED/);
});

test("fails when the T2 deploy.sh is missing", () => {
	prepare();
	rmSync(join(testRoot, "deploy", "enterprise", "deploy.sh"));
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/deploy\/enterprise\/deploy\.sh is required/,
	);
});

test("fails when a required daemon target is missing", () => {
	const distDir = prepare();
	const metadataPath = join(distDir, "daemon", "metadata.json");
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	metadata.targets = metadata.targets.filter((entry) => entry.target !== "linux-arm64");
	writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/missing target: linux-arm64/,
	);
});

test("fails when a daemon target file does not match metadata sha256", () => {
	const distDir = prepare();
	writeFileSync(join(distDir, "daemon", "beecodeai-linux-x64.tar.gz"), "tampered\n");
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/daemon target sha256 mismatch: linux-x64/,
	);
});

test("fails when the git installer source is missing", () => {
	prepare();
	rmSync(join(testRoot, "deploy", "enterprise", "git", "install-git.sh"));
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/deploy\/enterprise\/git\/install-git\.sh is required/,
	);
});

test("fails when a required git image is absent on the build host", () => {
	prepare();
	assert.throws(
		() =>
			releaseEnterprise({
				root: testRoot,
				writeImage: fakeWriteImage,
				assertImage: (image) => {
					throw new Error("missing git image: " + image);
				},
			}),
		/missing git image: gitea\/gitea:1\.27\.3/,
	);
});
