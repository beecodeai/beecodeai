import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { assertAsciiArtifactFileNames } from "./daemon-artifacts.mjs";
import { assertTeaToolsComplete, TEA_ASSETS } from "./tea-artifacts.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const buildIdPattern = /^\d{14}-[0-9a-f]{12}$/;

// Dependency images bundled into the offline package (Boss D1). Tags are fixed
// by the proposal; export goes through buildx (see defaultWriteImage).
export const IMAGE_ARTIFACTS = Object.freeze([
	{ file: "images/postgres17.docker", image: "postgres:17.11-bookworm" },
	{ file: "images/meilisearch.docker", image: "getmeili/meilisearch:v1.53.1" },
	{ file: "images/gitea-1.27.3.docker", image: "gitea/gitea:1.27.3" },
	{ file: "images/act_runner-0.6.1.docker", image: "gitea/act_runner:0.6.1" },
	{ file: "images/node-24-bookworm-slim.docker", image: "node:24-bookworm-slim" },
]);

// The enterprise bundle must ship every supported daemon target and both APKs.
// Windows first-install ships a Velopack Setup (windows-x64-setup plus a desktop feed); `--skip-windows-desktop`
// keeps only the raw windows-x64 daemon used by hostSync in-place upgrades.
const REQUIRED_TARGETS = Object.freeze([
	"linux-x64",
	"linux-arm64",
	"macos-x64",
	"macos-arm64",
	"windows-x64",
]);
const WINDOWS_SETUP_TARGET = "windows-x64-setup";
const REQUIRED_APPS = Object.freeze(["prod", "dev"]);

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function assertFile(path, label) {
	if (!existsSync(path) || !statSync(path).isFile())
		throw new Error(`${label} is required: ${path}`);
}

function listFiles(root) {
	const files = [];
	for (const entry of readdirSync(root, { withFileTypes: true })) {
		const full = join(root, entry.name);
		if (entry.isDirectory()) files.push(...listFiles(full));
		else if (entry.isFile()) files.push(full);
	}
	return files;
}

// Assert that a docker image archive actually contains every blob its
// manifest.json references. The export goes through buildx, which should always
// produce a complete archive; this post-condition catches a silent regression
// before an unusable image is packaged into the offline bundle.
export function assertImageArchiveComplete(path, image, spawn = spawnSync) {
	const list = spawn("tar", ["-tf", path], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
	if (list.error) throw list.error;
	if (list.status !== 0)
		throw new Error(
			`cannot read image archive for ${image} (exit ${list.status}): ${(list.stderr ?? "").trim()}`,
		);
	const entries = new Set(
		(list.stdout ?? "")
			.split("\n")
			.map((line) => line.replace(/\r$/, ""))
			.filter(Boolean),
	);
	const manifestRead = spawn("tar", ["-xOf", path, "manifest.json"], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (manifestRead.error) throw manifestRead.error;
	if (manifestRead.status !== 0 || !manifestRead.stdout)
		throw new Error(`image archive for ${image} is missing manifest.json: ${path}`);
	let manifest;
	try {
		manifest = JSON.parse(manifestRead.stdout);
	} catch {
		throw new Error(`image archive for ${image} has invalid manifest.json: ${path}`);
	}
	const required = new Set();
	for (const item of Array.isArray(manifest) ? manifest : []) {
		if (item?.Config) required.add(item.Config);
		for (const layer of item?.Layers ?? []) required.add(layer);
	}
	if (required.size === 0)
		throw new Error(`image archive for ${image} references no blobs in manifest.json`);
	const missing = [...required].filter((entry) => !entries.has(entry));
	if (missing.length > 0)
		throw new Error(
			`image archive for ${image} is incomplete: ${missing.length} blob(s) referenced by manifest.json are missing (e.g. ${missing[0]})`,
		);
}

// Export a dependency image into a loadable docker archive with its repo tag.
// `docker image save` can silently produce a metadata-only archive when the
// build host only has a containerd index without an exportable platform
// manifest; buildx materializes a complete platform image instead.
export function defaultWriteImage(image, output, spawn = spawnSync) {
	const dir = mkdtempSync(join(tmpdir(), "beecodeai-image-export-"));
	try {
		writeFileSync(join(dir, "Dockerfile"), `FROM ${image}\n`);
		const result = spawn(
			"docker",
			["buildx", "build", "--tag", image, "--output", `type=docker,dest=${output}`, dir],
			{ stdio: "inherit" },
		);
		if (result.error) throw result.error;
		if (result.status !== 0)
			throw new Error(`docker buildx export failed for ${image} (exit ${result.status})`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
	assertImageArchiveComplete(output, image);
}

function defaultAssertImage(image) {
	const result = spawnSync("docker", ["image", "inspect", image], { stdio: "ignore" });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`required git image is not present on the build host: ${image}`);
}

// Assembles the enterprise offline bundle from an already-built dist/ tree.
// Never rebuilds the Server, daemon targets, or webapp; only clips the built
// daemon/APK artifacts into the published /dl layout and saves dependency images.
export function releaseEnterprise({
	root = repoRoot,
	distDir = join(root, "dist"),
	deployScriptPath = join(root, "deploy", "enterprise", "deploy.sh"),
	deployEnvExamplePath = join(root, "deploy", "enterprise", "deploy.env.example"),
	installScriptPath = join(root, "deploy", "enterprise", "install.sh"),
	dockerInstallPath = join(root, "deploy", "enterprise", "docker-install"),
	cleanupScriptPath = join(root, "deploy", "cleanup-server-images.sh"),
	installPs1Path = join(root, "deploy", "enterprise", "install.ps1"),
	runbookPath = join(root, "docs", "enterprise-runbook.md"),
	componentsDir = join(root, "deploy", "enterprise", "components"),
	backupDir = join(root, "deploy", "enterprise", "backup"),
	requireWindowsSetup = true,
	writeImage = defaultWriteImage,
	assertImage = defaultAssertImage,
} = {}) {
	const buildInfoPath = join(distDir, "build-info.json");
	assertFile(buildInfoPath, "dist/build-info.json");
	const { buildId } = readJson(buildInfoPath);
	if (!buildIdPattern.test(buildId ?? ""))
		throw new Error(`Invalid build id: ${buildId}`);

	const distDaemonDir = join(distDir, "daemon");
	const metadataPath = join(distDaemonDir, "metadata.json");
	const serverDockerPath = join(distDir, "server.docker");
	const appDir = join(distDir, "app");
	assertFile(metadataPath, "dist/daemon/metadata.json");
	assertFile(serverDockerPath, "dist/server.docker");
	for (const [path, label] of [
		[deployScriptPath, "deploy/enterprise/deploy.sh"],
		[deployEnvExamplePath, "deploy/enterprise/deploy.env.example"],
		[installScriptPath, "deploy/enterprise/install.sh"],
		[dockerInstallPath, "deploy/enterprise/docker-install"],
		[cleanupScriptPath, "deploy/cleanup-server-images.sh"],
		[installPs1Path, "deploy/enterprise/install.ps1"],
		[runbookPath, "docs/enterprise-runbook.md"],
		[join(backupDir, "install.py"), "deploy/enterprise/backup/install.py"],
		[join(backupDir, "bin", "beecodeai-backup"), "deploy/enterprise/backup/bin/beecodeai-backup"],
	]) {
		assertFile(path, label);
	}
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
		assertFile(join(componentsDir, rel), `deploy/enterprise/components/${rel}`);
	}

	const baseMetadata = readJson(metadataPath);
	if (baseMetadata.schemaVersion !== 1)
		throw new Error("dist/daemon/metadata.json schemaVersion must be 1");
	if (baseMetadata.buildId !== buildId)
		throw new Error("dist/daemon/metadata.json buildId does not match build-info.json");
	const targetsByTarget = new Map(
		(baseMetadata.targets ?? []).map((entry) => [entry.target, entry]),
	);
	const validateTarget = (target) => {
		const entry = targetsByTarget.get(target);
		if (!entry) throw new Error(`metadata.json is missing target: ${target}`);
		const file = join(distDaemonDir, entry.file);
		assertFile(file, `daemon target ${target}`);
		if (entry.sha256 !== sha256(file))
			throw new Error(`daemon target sha256 mismatch: ${target}`);
		if (entry.size !== statSync(file).size)
			throw new Error(`daemon target size mismatch: ${target}`);
		if ((entry.platform === "linux" || entry.platform === "macos") && !entry.desktop) {
			throw new Error(
				`daemon target ${target} is missing the beecodeai-desktop host audit`,
			);
		}
	};
	for (const target of REQUIRED_TARGETS) validateTarget(target);
	// Windows Setup 默认必需；跳过桌面构建的演示包可以不带，但带了就要校验。
	if (requireWindowsSetup || targetsByTarget.has(WINDOWS_SETUP_TARGET)) {
		validateTarget(WINDOWS_SETUP_TARGET);
	}
	const allowedTargets = new Set([...REQUIRED_TARGETS, WINDOWS_SETUP_TARGET]);
	for (const target of targetsByTarget.keys()) {
		if (!allowedTargets.has(target))
			throw new Error(`metadata.json contains unknown target: ${target}`);
	}

	const tools = baseMetadata.tools ?? [];
	assertTeaToolsComplete(tools);
	const assetByKey = new Map(
		Object.values(TEA_ASSETS).map((asset) => [asset.platform + "-" + asset.arch, asset]),
	);
	const resolvedTools = [];
	for (const entry of tools) {
		const key = entry.platform + "-" + entry.arch;
		if (!assetByKey.has(key))
			throw new Error(`metadata.json contains unknown tea tool: ${entry.file}`);
		const file = join(distDaemonDir, entry.file);
		assertFile(file, `tea tool ${key}`);
		if (entry.sha256 !== sha256(file))
			throw new Error(`tea tool sha256 mismatch: ${key}`);
		if (entry.size !== statSync(file).size)
			throw new Error(`tea tool size mismatch: ${key}`);
		resolvedTools.push(entry);
	}

	const apps = [];
	for (const name of REQUIRED_APPS) {
		const source = join(appDir, `${name}.apk`);
		assertFile(source, `dist/app/${name}.apk`);
		apps.push({
			name,
			file: `beecodeai-android-${name}.apk`,
			displayName: `艺爪编程-${name === "prod" ? "正式版" : "开发版"}-${buildId}.apk`,
			sha256: sha256(source),
			size: statSync(source).size,
		});
	}
	const metadata = {
		schemaVersion: 1,
		buildId,
		gitSha: baseMetadata.gitSha,
		createdAt: baseMetadata.createdAt ?? Date.now(),
		targets: baseMetadata.targets,
		apps,
		tools: resolvedTools,
	};
	assertAsciiArtifactFileNames(metadata);

	const enterpriseRoot = join(distDir, "enterprise");
	const finalDir = join(enterpriseRoot, `beecodeai-enterprise-${buildId}`);
	const stagingDir = join(enterpriseRoot, `.beecodeai-enterprise-${buildId}.staging`);
	rmSync(stagingDir, { recursive: true, force: true });
	mkdirSync(stagingDir, { recursive: true });
	try {
		cpSync(deployScriptPath, join(stagingDir, "deploy.sh"));
		chmodSync(join(stagingDir, "deploy.sh"), 0o755);
		cpSync(deployEnvExamplePath, join(stagingDir, "deploy.env.example"));
		chmodSync(join(stagingDir, "deploy.env.example"), 0o644);
		cpSync(dockerInstallPath, join(stagingDir, "docker-install"));
		chmodSync(join(stagingDir, "docker-install"), 0o755);
		cpSync(cleanupScriptPath, join(stagingDir, "cleanup-server-images.sh"));
		chmodSync(join(stagingDir, "cleanup-server-images.sh"), 0o755);
		cpSync(serverDockerPath, join(stagingDir, "server.docker"));
		cpSync(componentsDir, join(stagingDir, "components"), { recursive: true });
		mkdirSync(join(stagingDir, "images"), { recursive: true });
		for (const { file, image } of IMAGE_ARTIFACTS) {
			assertImage(image);
			writeImage(image, join(stagingDir, file));
		}

		const artifactsDir = join(stagingDir, "server-artifacts", buildId);
		mkdirSync(artifactsDir, { recursive: true });
		for (const entry of metadata.targets) {
			cpSync(join(distDaemonDir, entry.file), join(artifactsDir, entry.file));
		}
		for (const entry of metadata.tools) {
			cpSync(join(distDaemonDir, entry.file), join(artifactsDir, entry.file));
		}
		for (const [source, file, mode] of [
			[installScriptPath, "install.sh", 0o755],
			[installPs1Path, "install.ps1", undefined],
		]) {
			cpSync(source, join(artifactsDir, file));
			if (mode !== undefined) chmodSync(join(artifactsDir, file), mode);
		}
		for (const app of apps) {
			cpSync(join(appDir, `${app.name}.apk`), join(artifactsDir, app.file));
		}
		writeFileSync(
			join(artifactsDir, "metadata.json"),
			`${JSON.stringify(metadata, null, 2)}\n`,
		);

		// Re-read what actually landed on disk so the published bundle is
		// self-verifying, not just the staging inputs.
		for (const entry of metadata.targets) {
			const file = join(artifactsDir, entry.file);
			if (entry.sha256 !== sha256(file) || entry.size !== statSync(file).size)
				throw new Error(`published daemon target mismatch: ${entry.target}`);
		}
		for (const app of apps) {
			const file = join(artifactsDir, app.file);
			if (app.sha256 !== sha256(file) || app.size !== statSync(file).size)
				throw new Error(`published app mismatch: ${app.name}`);
		}
		for (const entry of metadata.tools) {
			const file = join(artifactsDir, entry.file);
			if (entry.sha256 !== sha256(file) || entry.size !== statSync(file).size)
				throw new Error(`published tea tool mismatch: ${entry.file}`);
		}

		const expectedFiles = [
			"metadata.json",
			"install.sh",
			"install.ps1",
			...metadata.targets.map((entry) => entry.file),
			...apps.map((app) => app.file),
			...metadata.tools.map((entry) => entry.file),
		].sort();
		const actualFiles = readdirSync(artifactsDir).sort();
		if (JSON.stringify(actualFiles) !== JSON.stringify(expectedFiles))
			throw new Error(
				`server-artifacts/${buildId}/ layout mismatch: ${actualFiles.join(", ")}`,
			);

		const windowsSetup = metadata.targets.find(
			(entry) => entry.target === WINDOWS_SETUP_TARGET,
		);
		if (windowsSetup) {
			if (!windowsSetup.deployment || !Array.isArray(windowsSetup.feed?.files))
				throw new Error("Windows Setup metadata is missing deployment/feed");
			if (!/^[a-z0-9][a-z0-9-]{0,30}$/.test(windowsSetup.deployment))
				throw new Error("invalid Windows desktop deployment: " + windowsSetup.deployment);
			const desktopFeedDir = join(
				stagingDir,
				"server-artifacts",
				"desktop",
				windowsSetup.deployment,
			);
			mkdirSync(desktopFeedDir, { recursive: true });
			for (const entry of windowsSetup.feed.files) {
				const source = join(distDaemonDir, "desktop-feed", entry.file);
				if (sha256(source) !== entry.sha256 || statSync(source).size !== entry.size)
					throw new Error("desktop feed mismatch: " + entry.file);
				cpSync(source, join(desktopFeedDir, entry.file));
			}
		}

		cpSync(runbookPath, join(stagingDir, "RUNBOOK.md"));
		cpSync(backupDir, join(stagingDir, "backup"), { recursive: true });

		const sums = listFiles(stagingDir)
			.map((file) => ({
				rel: relative(stagingDir, file).split(sep).join("/"),
				hash: sha256(file),
			}))
			.sort((left, right) => left.rel.localeCompare(right.rel));
		writeFileSync(
			join(stagingDir, "SHA256SUMS"),
			`${sums.map((entry) => `${entry.hash}  ${entry.rel}`).join("\n")}\n`,
		);

		rmSync(finalDir, { recursive: true, force: true });
		renameSync(stagingDir, finalDir);
	} catch (error) {
		rmSync(stagingDir, { recursive: true, force: true });
		throw error;
	}
	return { buildId, directory: finalDir, metadata };
}

function printInstructions(result) {
	console.log(`Enterprise bundle: ${result.directory}`);
	console.log("");
	console.log("Verify:");
	console.log(`  cd ${result.directory} && sha256sum -c SHA256SUMS`);
	console.log("");
	console.log("Deliver (USB / preinstall):");
	console.log(
		"  1. Copy the whole bundle directory to the target machine (USB drive or preinstalled image).",
	);
	console.log(
		"  2. On that machine run ./deploy.sh from the copied directory (see RUNBOOK.md).",
	);
	console.log(
		"No upload happens here: the bundle is only written under dist/enterprise/.",
	);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	const args = process.argv.slice(2);
	const skipWindowsDesktop = args.includes("--skip-windows-desktop");
	const unknown = args.filter((arg) => arg !== "--skip-windows-desktop");
	if (unknown.length > 0)
		throw new Error(
			`deploy/release.mjs does not accept arguments: ${unknown.join(" ")}`,
		);
	printInstructions(releaseEnterprise({ requireWindowsSetup: !skipWindowsDesktop }));
}
