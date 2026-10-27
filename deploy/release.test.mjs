import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import test, { after } from "node:test";
import { gzipSync } from "node:zlib";
import {
	assertImageArchiveComplete,
	defaultWriteImage,
	releaseEnterprise,
} from "./release.mjs";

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
		{
			target: "linux-x64",
			platform: "linux",
			arch: "x64",
			file: "beecodeai-linux-x64.tar.gz",
			format: "tar.gz",
			desktop: { file: "beecodeai-desktop", sha256: "0".repeat(64), size: 1, buildId, arch: "x64" },
		},
		{
			target: "linux-arm64",
			platform: "linux",
			arch: "arm64",
			file: "beecodeai-linux-arm64.tar.gz",
			format: "tar.gz",
			desktop: { file: "beecodeai-desktop", sha256: "0".repeat(64), size: 1, buildId, arch: "arm64" },
		},
		{
			target: "macos-x64",
			platform: "macos",
			arch: "x64",
			file: "beecodeai-macos-x64.zip",
			format: "zip",
			desktop: { file: "beecodeai-desktop", sha256: "0".repeat(64), size: 1, buildId, arch: "x64" },
		},
		{
			target: "macos-arm64",
			platform: "macos",
			arch: "arm64",
			file: "beecodeai-macos-arm64.zip",
			format: "zip",
			desktop: { file: "beecodeai-desktop", sha256: "0".repeat(64), size: 1, buildId, arch: "arm64" },
		},
		{ target: "windows-x64", platform: "windows", arch: "x64", file: "beecodeai-windows-x64.exe", format: "raw" },
		{
			target: "windows-x64-setup",
			platform: "windows",
			arch: "x64",
			file: "beecodeai-windows-x64-setup.exe",
			displayName: "艺爪编程安装程序-" + buildId + ".exe",
			format: "exe",
		},
	];
}

function toolFixtures() {
	return [
		{ platform: "linux", arch: "x64", file: "tea-0.16.0-linux-amd64" },
		{ platform: "linux", arch: "arm64", file: "tea-0.16.0-linux-arm64" },
		{ platform: "macos", arch: "x64", file: "tea-0.16.0-darwin-amd64" },
		{ platform: "macos", arch: "arm64", file: "tea-0.16.0-darwin-arm64" },
		{ platform: "windows", arch: "x64", file: "tea-0.16.0-windows-amd64.exe" },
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
	const windowsSetup = targets.find((entry) => entry.target === "windows-x64-setup");
	if (windowsSetup) {
		const feedDir = join(daemonDir, "desktop-feed");
		mkdirSync(feedDir, { recursive: true });
		const nupkgName = "BeeCodeAI-Desktop-v7-1.20261018.112352-full.nupkg";
		writeFileSync(join(feedDir, "releases.win.json"), "{}\n");
		writeFileSync(join(feedDir, nupkgName), "nupkg\n");
		windowsSetup.deployment = "v7";
		windowsSetup.packId = "BeeCodeAI-Desktop-v7";
		windowsSetup.packVersion = "1.20261018.112352";
		windowsSetup.vpkVersion = "1.3.39-g8d2844f";
		windowsSetup.feed = {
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
		};
	}
	const tools = toolFixtures().map((entry) => {
		const filePath = join(daemonDir, entry.file);
		writeFileSync(filePath, "tea:" + entry.platform + "-" + entry.arch + "\n");
		return {
			tool: "tea",
			version: "0.16.0",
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
				tools,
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

function dropWindowsSetup(distDir) {
	const metadataPath = join(distDir, "daemon", "metadata.json");
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	metadata.targets = metadata.targets.filter(
		(entry) => entry.target !== "windows-x64-setup",
	);
	writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
	rmSync(join(distDir, "daemon", "beecodeai-windows-x64-setup.exe"), { force: true });
}

function createEnterpriseSources(root) {
	write(join(root, "deploy", "enterprise", "deploy.sh"), "#!/usr/bin/env bash\necho deploy\n");
	write(join(root, "deploy", "enterprise", "install.sh"), "#!/usr/bin/env bash\necho install\n");
	write(join(root, "deploy", "enterprise", "deploy.env.example"), "DEPLOYMENT=default\n");
	write(join(root, "deploy", "enterprise", "docker-install"), "#!/usr/bin/env bash\necho docker-install\n");
	write(join(root, "deploy", "cleanup-server-images.sh"), "#!/usr/bin/env bash\necho cleanup\n");
	write(join(root, "deploy", "enterprise", "install.ps1"), "Write-Host install\n");
	write(join(root, "docs", "enterprise-runbook.md"), "# RUNBOOK\n");
	for (const rel of [
		"lib/common.sh",
		"postgres/compose.yaml",
		"postgres/install.sh",
		"meilisearch/compose.yaml",
		"meilisearch/install.sh",
		"server/compose.yaml",
		"server/install.sh",
		"gitea/compose.yaml",
		"gitea/install.sh",
		"gitea/README.md",
		"gitea-runner/compose.yaml",
		"gitea-runner/install.sh",
		"gitea-runner/gitea-runner.env.example",
		"gitea-runner/README.md",
	]) {
		write(join(root, "deploy", "enterprise", "components", rel), "# " + rel + "\n");
	}
	write(join(root, "deploy", "enterprise", "backup", "install.py"), "#!/usr/bin/env python3\nprint(\"backup-install\")\n");
	write(join(root, "deploy", "enterprise", "backup", "bin", "beecodeai-backup"), "#!/usr/bin/env python3\nprint(\"backup\")\n");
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
		"backup",
		"cleanup-server-images.sh",
		"components",
		"deploy.env.example",
		"deploy.sh",
		"docker-install",
		"images",
		"server-artifacts",
		"server.docker",
	]);
	assert.equal(
		readFileSync(join(bundle, "deploy.sh"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "deploy.sh"), "utf8"),
	);
	assert.equal(
		readFileSync(join(bundle, "docker-install"), "utf8"),
		readFileSync(join(testRoot, "deploy", "enterprise", "docker-install"), "utf8"),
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
		readFileSync(join(bundle, "components", "gitea", "install.sh"), "utf8"),
		"# gitea/install.sh\n",
	);
	assert.equal(
		readFileSync(join(bundle, "components", "gitea", "README.md"), "utf8"),
		"# gitea/README.md\n",
	);
	assert.equal(
		readFileSync(join(bundle, "images", "gitea-1.27.3.docker"), "utf8"),
		"docker-image:gitea/gitea:1.27.3\n",
	);
	assert.equal(
		readFileSync(join(bundle, "images", "act_runner-0.6.1.docker"), "utf8"),
		"docker-image:gitea/act_runner:0.6.1\n",
	);
	assert.equal(
		readFileSync(join(bundle, "images", "node-24-bookworm-slim.docker"), "utf8"),
		"docker-image:node:24-bookworm-slim\n",
	);

	const artifacts = join(bundle, "server-artifacts", buildId);
	assert.deepEqual(readdirSync(artifacts).sort(), [
		"beecodeai-android-dev.apk",
		"beecodeai-android-prod.apk",
		"beecodeai-linux-arm64.tar.gz",
		"beecodeai-linux-x64.tar.gz",
		"beecodeai-macos-arm64.zip",
		"beecodeai-macos-x64.zip",
		"beecodeai-windows-x64-setup.exe",
		"beecodeai-windows-x64.exe",
		"install.ps1",
		"install.sh",
		"metadata.json",
		"tea-0.16.0-darwin-amd64",
		"tea-0.16.0-darwin-arm64",
		"tea-0.16.0-linux-amd64",
		"tea-0.16.0-linux-arm64",
		"tea-0.16.0-windows-amd64.exe",
	]);
	const desktopFeed = join(bundle, "server-artifacts", "desktop", "v7");
	assert.deepEqual(readdirSync(desktopFeed).sort(), [
		"BeeCodeAI-Desktop-v7-1.20261018.112352-full.nupkg",
		"releases.win.json",
	]);
	const metadata = JSON.parse(readFileSync(join(artifacts, "metadata.json"), "utf8"));
	assert.equal(metadata.schemaVersion, 1);
	assert.equal(metadata.buildId, buildId);
	assert.equal(metadata.gitSha, gitSha);
	assert.equal(metadata.createdAt, 1789000000000);
	const distMetadata = JSON.parse(readFileSync(join(distDir, "daemon", "metadata.json"), "utf8"));
	assert.deepEqual(metadata.targets, distMetadata.targets);
	assert.deepEqual(metadata.tools, distMetadata.tools);
	assert.deepEqual(metadata.apps, [
		{
			name: "prod",
			file: "beecodeai-android-prod.apk",
			displayName: "艺爪编程-正式版-" + buildId + ".apk",
			sha256: sha256(join(distDir, "app", "prod.apk")),
			size: statSync(join(distDir, "app", "prod.apk")).size,
		},
		{
			name: "dev",
			file: "beecodeai-android-dev.apk",
			displayName: "艺爪编程-开发版-" + buildId + ".apk",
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

test("fails when docker-install is missing", () => {
	prepare();
	rmSync(join(testRoot, "deploy", "enterprise", "docker-install"));
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/deploy\/enterprise\/docker-install is required/,
	);
});

test("rejects a corrupted desktop feed", () => {
	const distDir = prepare();
	const feedDir = join(distDir, "daemon", "desktop-feed");
	const nupkg = readdirSync(feedDir).find((name) => name.endsWith("-full.nupkg"));
	writeFileSync(join(feedDir, nupkg), "corrupted\n");
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/desktop feed mismatch/,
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

test("allows a missing windows-x64-setup when requireWindowsSetup is false", () => {
	const distDir = prepare();
	dropWindowsSetup(distDir);
	const result = releaseEnterprise({
		root: testRoot,
		requireWindowsSetup: false,
		writeImage: fakeWriteImage,
		assertImage: () => {},
	});
	const artifacts = join(result.directory, "server-artifacts", buildId);
	assert.equal(readdirSync(artifacts).includes("beecodeai-windows-x64-setup.exe"), false);
	const metadata = JSON.parse(readFileSync(join(artifacts, "metadata.json"), "utf8"));
	assert.deepEqual(
		metadata.targets.map((entry) => entry.target),
		["linux-x64", "linux-arm64", "macos-x64", "macos-arm64", "windows-x64"],
	);
});

test("still requires windows-x64-setup by default", () => {
	const distDir = prepare();
	dropWindowsSetup(distDir);
	assert.throws(
		() =>
			releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/missing target: windows-x64-setup/,
	);
});

test("rejects an unknown daemon target in metadata", () => {
	const distDir = prepare();
	const metadataPath = join(distDir, "daemon", "metadata.json");
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	metadata.targets.push({
		target: "plan9-x64",
		platform: "plan9",
		arch: "x64",
		file: "plan9.bin",
		format: "raw",
		sha256: "0",
		size: 0,
	});
	writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
	assert.throws(
		() =>
			releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/unknown target: plan9-x64/,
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

test("rejects non-ASCII artifact file names", () => {
	const distDir = prepare();
	const metadataPath = join(distDir, "daemon", "metadata.json");
	const metadata = JSON.parse(readFileSync(metadataPath, "utf8"));
	const entry = metadata.targets.find((target) => target.target === "linux-x64");
	renameSync(join(distDir, "daemon", entry.file), join(distDir, "daemon", "艺爪编程.tar.gz"));
	entry.file = "艺爪编程.tar.gz";
	writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + "\n");
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/Daemon artifact file name must be ASCII/,
	);
});

test("fails when a component installer source is missing", () => {
	prepare();
	rmSync(join(testRoot, "deploy", "enterprise", "components", "gitea", "install.sh"));
	assert.throws(
		() => releaseEnterprise({ root: testRoot, writeImage: fakeWriteImage, assertImage: () => {} }),
		/deploy\/enterprise\/components\/gitea\/install\.sh is required/,
	);
});

test("fails when a required component image is absent on the build host", () => {
	prepare();
	assert.throws(
		() =>
			releaseEnterprise({
				root: testRoot,
				writeImage: fakeWriteImage,
				assertImage: (image) => {
					if (image === "gitea/gitea:1.27.3") throw new Error("missing component image: " + image);
				},
			}),
		/missing component image: gitea\/gitea:1\.27\.3/,
	);
});

function makeImageArchive(archivePath, { manifest, blobs, gzip = false }) {
	const dir = join(testRoot, "archive-src-" + Math.random().toString(36).slice(2));
	mkdirSync(dir, { recursive: true });
	if (manifest !== undefined)
		writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
	for (const blob of blobs) write(join(dir, blob), blob + "\n");
	const tarPath = gzip ? archivePath + ".tar" : archivePath;
	const entries = manifest === undefined ? blobs : ["manifest.json", ...blobs];
	const result = spawnSync("tar", ["-cf", tarPath, ...entries], {
		cwd: dir,
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr || result.stdout);
	if (gzip) {
		writeFileSync(archivePath, gzipSync(readFileSync(tarPath)));
		rmSync(tarPath, { force: true });
	}
}

test("accepts a complete docker image archive", () => {
	prepare();
	const archive = join(testRoot, "complete.docker");
	makeImageArchive(archive, {
		manifest: [
			{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1", "blobs/sha256/layer2"] },
		],
		blobs: ["blobs/sha256/config", "blobs/sha256/layer1", "blobs/sha256/layer2"],
	});
	assert.doesNotThrow(() => assertImageArchiveComplete(archive, "example/image:tag"));
});

test("accepts a gzipped complete docker image archive", () => {
	prepare();
	const archive = join(testRoot, "complete.docker");
	makeImageArchive(archive, {
		manifest: [{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1"] }],
		blobs: ["blobs/sha256/config", "blobs/sha256/layer1"],
		gzip: true,
	});
	assert.doesNotThrow(() => assertImageArchiveComplete(archive, "example/image:tag"));
});

test("rejects a manifest-only image archive whose blobs are missing", () => {
	prepare();
	const archive = join(testRoot, "incomplete.docker");
	makeImageArchive(archive, {
		manifest: [
			{
				Config: "blobs/sha256/357e14dd8105e8ce58cbd8dee32a3cbf56409110dea7abf92ca01d725e1e83f9",
				Layers: [
					"blobs/sha256/f7ee36c9aa34bbb665f975c76e5c0d1607f0674b94c84cfb0061f87006ea5d10",
					"blobs/sha256/e00c0c42a9d2fb4bdec4777d1571c54b23571b75a55be3c7d57af87a0d9d2757",
				],
			},
		],
		blobs: [],
	});
	assert.throws(
		() => assertImageArchiveComplete(archive, "getmeili/meilisearch:v1.53.1"),
		/is incomplete: 3 blob\(s\)/,
	);
});

test("rejects an image archive without manifest.json", () => {
	prepare();
	const archive = join(testRoot, "no-manifest.docker");
	makeImageArchive(archive, { blobs: ["blobs/sha256/layer1"] });
	assert.throws(
		() => assertImageArchiveComplete(archive, "example/image:tag"),
		/is missing manifest\.json/,
	);
});

test("defaultWriteImage exports via docker buildx with the repo tag", () => {
	prepare();
	const archive = join(testRoot, "buildx.docker");
	const fakeSpawn = (_cmd, args) => {
		assert.equal(args[0], "buildx");
		const destArg = args.find((arg) => String(arg).startsWith("type=docker,dest="));
		const dest = String(destArg).slice("type=docker,dest=".length);
		makeImageArchive(dest, {
			manifest: [{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1"] }],
			blobs: ["blobs/sha256/config", "blobs/sha256/layer1"],
		});
		return { status: 0 };
	};
	assert.doesNotThrow(() => defaultWriteImage("example/image:tag", archive, fakeSpawn));
});

test("defaultWriteImage fails when docker buildx export fails", () => {
	prepare();
	const archive = join(testRoot, "buildx-fail.docker");
	assert.throws(
		() => defaultWriteImage("example/image:tag", archive, () => ({ status: 1 })),
		/docker buildx export failed/,
	);
});

test("defaultWriteImage fails when the exported archive is incomplete", () => {
	prepare();
	const archive = join(testRoot, "buildx-incomplete.docker");
	const fakeSpawn = (_cmd, args) => {
		const destArg = args.find((arg) => String(arg).startsWith("type=docker,dest="));
		const dest = String(destArg).slice("type=docker,dest=".length);
		makeImageArchive(dest, {
			manifest: [{ Config: "blobs/sha256/config", Layers: ["blobs/sha256/layer1"] }],
			blobs: [],
		});
		return { status: 0 };
	};
	assert.throws(
		() => defaultWriteImage("example/image:tag", archive, fakeSpawn),
		/is incomplete/,
	);
});

test("customer runbook contains no internal markers", () => {
	const content = readFileSync(resolve("docs/enterprise-runbook.md"), "utf8");
	const forbidden = [
		"发布团队",
		"Boss",
		"MacDS",
		"SEC-01",
		"release.mjs",
		"build-all",
		"repo-membership-coverage",
		"test:e2e:server",
		"docs/release-build.md",
		"docs/deploy-daemon.md",
		"docs/gitea-integration.md",
		"server/scripts",
		"ADR-002",
	];
	for (const marker of forbidden) {
		assert.ok(!content.includes(marker), "customer runbook must not contain internal marker: " + marker);
	}
});
