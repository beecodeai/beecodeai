import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";

export const DAEMON_TARGETS = Object.freeze({
	"linux-x64": {
		raw: "linux-x64",
		platform: "linux",
		architecture: "x64",
		archive: "tar",
	},
	"linux-arm64": {
		raw: "linux-arm64",
		platform: "linux",
		architecture: "arm64",
		archive: "tar",
	},
	"windows-x64": {
		raw: "windows-x64",
		platform: "windows",
		architecture: "x64",
		archive: null,
	},
	"macos-x64": {
		raw: "darwin-x64",
		platform: "macos",
		architecture: "x64",
		archive: "zip",
	},
	"macos-arm64": {
		raw: "darwin-arm64",
		platform: "macos",
		architecture: "arm64",
		archive: "zip",
	},
});

export function targetDefinition(target) {
	const definition = DAEMON_TARGETS[target];
	if (!definition) throw new Error(`Unsupported daemon target: ${target}`);
	return definition;
}

/** 打包产出的磁盘文件名只允许 ASCII；中文名只出现在界面与下载响应（displayName）。 */
export const ARTIFACT_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export function assertAsciiArtifactFileNames(metadata) {
	for (const entry of metadata.targets ?? []) {
		if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.file))
			throw new Error(`Daemon artifact file name must be ASCII: ${entry.file}`);
	}
	for (const entry of metadata.apps ?? []) {
		if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.file))
			throw new Error(`App artifact file name must be ASCII: ${entry.file}`);
	}
	for (const entry of metadata.tools ?? []) {
		if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.file))
			throw new Error(`Tea artifact file name must be ASCII: ${entry.file}`);
	}
}

/** 把构建期取回的 tea 二进制落到 /dl 目录，并回算出 metadata.tools 条目。 */
function materializeTools({ tools, outputDir }) {
	const entries = [];
	for (const tool of tools) {
		const metadata = tool?.metadata;
		const sourcePath = tool?.sourcePath;
		if (!metadata || typeof metadata.file !== "string" || !sourcePath)
			throw new Error("Tea tool entry needs { sourcePath, metadata.file }");
		if (!existsSync(sourcePath))
			throw new Error(`Tea tool source is missing: ${metadata.file}`);
		const destination = join(outputDir, metadata.file);
		copyFileSync(sourcePath, destination);
		if (metadata.platform !== "windows") chmodSync(destination, 0o755);
		const digest = sha256(destination);
		if (metadata.sha256 && metadata.sha256 !== digest)
			throw new Error(`Tea tool sha256 mismatch: ${metadata.file}`);
		entries.push({
			tool: metadata.tool ?? "tea",
			version: metadata.version,
			platform: metadata.platform,
			arch: metadata.arch,
			file: metadata.file,
			sha256: digest,
			size: statSync(destination).size,
		});
	}
	return entries;
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function runArchive(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${command} failed with exit code ${result.status}`);
}

/** 列出已打包归档的成员名；tar 用 -tzf，zip 用 unzip -Z1。 */
function listArchiveEntries(archivePath, archive) {
	const command = archive === "tar" ? "tar" : "unzip";
	const args = archive === "tar" ? ["-tzf", archivePath] : ["-Z1", archivePath];
	const result = spawnSync(command, args, { encoding: "utf8" });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${command} listing failed for ${archivePath}`);
	return result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean);
}

function packageArchive({
	archive,
	packageDir,
	output,
	files,
}) {
	if (archive === "tar") {
		runArchive("tar", [
			"--sort=name",
			"--mtime=@0",
			"--owner=0",
			"--group=0",
			"--numeric-owner",
			"-czf",
			output,
			"-C",
			packageDir,
			...files,
		]);
		return;
	}
	runArchive(
		"zip",
	["-X", "-q", output, ...files],
		packageDir,
	);
}

function archiveName(target, definition) {
	if (!definition.archive) return undefined;
	return `beecodeai-${target}.${definition.archive === "tar" ? "tar.gz" : "zip"}`;
}

function packageTarget({
	target,
	buildId,
	rawDir,
	outputDir,
	releaseDir,
	windowsSetupPath,
	windowsDesktopPath,
	windowsDesktopAuditPath,
	windowsDesktopFeedDir,
	desktopByTarget,
	skipWindowsSetup,
	packageRoot,
}) {
	const definition = targetDefinition(target);
	const extension = definition.platform === "windows" ? ".exe" : "";
	const rawDaemonName = `beecodeai-${definition.raw}${extension}`;
	const rawBinary = join(rawDir, rawDaemonName);
	const rawAudit = join(rawDir, `beecodeai-${definition.raw}.audit.json`);
	const audit = JSON.parse(readFileSync(rawAudit, "utf8"));
	if (audit.buildId !== buildId || audit.sha256 !== sha256(rawBinary)) {
		throw new Error(`Daemon audit mismatch: ${target}`);
	}
	const packageDir = join(packageRoot, target);
	mkdirSync(packageDir, { recursive: true });
	const binaryName =
		definition.platform === "windows" ? "beecodeai.exe" : "beecodeai";
	const setupName = "beecodeai-windows-x64-setup.exe";
	copyFileSync(rawBinary, join(packageDir, binaryName));
	const setupPath =
		definition.platform === "windows" && !skipWindowsSetup
			? windowsSetupPath ?? join(releaseDir, setupName)
			: null;
	const hasSetup = setupPath !== null && existsSync(setupPath);
	if (
		definition.platform === "windows" &&
		!skipWindowsSetup &&
		windowsSetupPath !== undefined &&
		!hasSetup
	) {
		throw new Error(`Windows Setup artifact is required: ${setupPath}`);
	}
	let desktopAudit;
	if (definition.platform === "windows") {
		if (hasSetup) {
			if (!windowsDesktopPath || !windowsDesktopAuditPath) {
				throw new Error("Windows Desktop artifact and audit are required");
			}
			desktopAudit = JSON.parse(readFileSync(windowsDesktopAuditPath, "utf8"));
			const daemonStats = statSync(rawBinary);
			const setupStats = statSync(setupPath);
			if (
				desktopAudit.buildId !== buildId ||
				desktopAudit.daemon?.file !== "beecodeai.exe" ||
				desktopAudit.daemon?.sha256 !== sha256(rawBinary) ||
				desktopAudit.daemon?.fileSize !== daemonStats.size ||
				desktopAudit.desktop?.file !== "beecodeai-desktop.exe" ||
				desktopAudit.desktop?.sha256 !== sha256(windowsDesktopPath) ||
				desktopAudit.desktop?.fileSize !== statSync(windowsDesktopPath).size ||
				desktopAudit.setup?.file !== "beecodeai-windows-x64-setup.exe" ||
				desktopAudit.setup?.sha256 !== sha256(setupPath) ||
				desktopAudit.setup?.fileSize !== setupStats.size
			) {
				throw new Error(`Desktop audit mismatch: ${target}`);
			}
			if (!windowsDesktopFeedDir) {
				throw new Error("Windows desktop feed directory is required");
			}
			const feedDir = join(outputDir, "desktop-feed");
			mkdirSync(feedDir, { recursive: true });
			for (const entry of desktopAudit.feed?.files ?? []) {
				const source = join(windowsDesktopFeedDir, entry.file);
				if (sha256(source) !== entry.sha256 || statSync(source).size !== entry.size) {
					throw new Error("Desktop feed mismatch: " + entry.file);
				}
				copyFileSync(source, join(feedDir, entry.file));
			}
			if (!existsSync(join(feedDir, "releases.win.json"))) {
				throw new Error("Desktop feed is missing releases.win.json");
			}
			copyFileSync(setupPath, join(outputDir, setupName));
		}
	} else {
		chmodSync(join(packageDir, binaryName), 0o755);
	}
	let hostDesktop;
	if (definition.platform === "linux" || definition.platform === "macos") {
		const desktop = desktopByTarget?.[target];
		if (!desktop?.binaryPath || !desktop?.audit) {
			throw new Error(
				`Host target ${target} requires a beecodeai-desktop host artifact`,
			);
		}
		const hostAudit = desktop.audit;
		if (
			hostAudit.buildId !== buildId ||
			hostAudit.arch !== definition.architecture ||
			hostAudit.file !== "beecodeai-desktop" ||
			hostAudit.sha256 !== sha256(desktop.binaryPath) ||
			hostAudit.size !== statSync(desktop.binaryPath).size
		) {
			throw new Error(`Host audit mismatch: ${target}`);
		}
		copyFileSync(desktop.binaryPath, join(packageDir, "beecodeai-desktop"));
		chmodSync(join(packageDir, "beecodeai-desktop"), 0o755);
		hostDesktop = {
			file: "beecodeai-desktop",
			sha256: hostAudit.sha256,
			size: hostAudit.size,
			buildId: hostAudit.buildId,
			arch: hostAudit.arch,
		};
	}
	const baseAudit = {
		...audit,
		target,
		platform: definition.platform,
		architecture: definition.architecture,
		...(desktopAudit ? { desktop: desktopAudit } : {}),
		...(hostDesktop ? { desktop: hostDesktop } : {}),
	};
	// Windows publishes two /dl artifacts with two distinct purposes: the raw
	// daemon exe for the host's in-place replacement (hostSync) and the Velopack
	// Setup for first install. Keep the daemon entry first for a stable order.
	// A daemon-only build (build-daemon.mjs --target windows-x64) publishes the
	// raw daemon entry alone.
	if (definition.platform === "windows") {
		const daemonPath = join(outputDir, rawDaemonName);
		copyFileSync(rawBinary, daemonPath);
		const entries = [
			{
				audit: baseAudit,
				metadata: {
					target,
					platform: definition.platform,
					arch: definition.architecture,
					file: rawDaemonName,
					format: "raw",
					sha256: sha256(daemonPath),
					size: statSync(daemonPath).size,
				},
			},
		];
		if (hasSetup) {
			const setupPublished = join(outputDir, setupName);
			entries.push({
				audit: { ...baseAudit, target: `${target}-setup` },
				metadata: {
					target: `${target}-setup`,
					platform: definition.platform,
					arch: definition.architecture,
					file: setupName,
					displayName: `艺爪编程安装程序-${buildId}.exe`,
					format: "exe",
					sha256: sha256(setupPublished),
					size: statSync(setupPublished).size,
					...(desktopAudit
						? {
								deployment: desktopAudit.deployment,
								packId: desktopAudit.packId,
								packVersion: desktopAudit.packVersion,
								vpkVersion: desktopAudit.vpkVersion,
								feed: desktopAudit.feed,
							}
						: {}),
				},
			});
		}
		return entries;
	}
	const bundleName = archiveName(target, definition);
	const packagedPath = join(outputDir, bundleName);
	const archiveFiles = [binaryName];
	if (definition.platform === "linux" || definition.platform === "macos")
		archiveFiles.push("beecodeai-desktop");
	packageArchive({
		archive: definition.archive,
		packageDir,
		output: packagedPath,
		files: archiveFiles,
	});
	if (definition.platform === "linux" || definition.platform === "macos") {
		const entries = listArchiveEntries(packagedPath, definition.archive);
		if (!entries.includes("beecodeai-desktop")) {
			throw new Error(`Host is missing from ${bundleName}`);
		}
	}
	return [
		{
			audit: baseAudit,
			metadata: {
				target,
				platform: definition.platform,
				arch: definition.architecture,
				file: bundleName,
				format: definition.archive === "tar" ? "tar.gz" : "zip",
				sha256: sha256(packagedPath),
				size: statSync(packagedPath).size,
				...(hostDesktop ? { desktop: hostDesktop } : {}),
			},
		},
	];
}

export function packageDaemonArtifacts({
	buildId,
	gitSha,
	rawDir,
	outputDir,
	releaseDir,
	targets,
	windowsSetupPath,
	windowsDesktopPath,
	windowsDesktopAuditPath,
	windowsDesktopFeedDir,
	desktopByTarget,
	skipWindowsSetup = false,
	tools = [],
	createdAt = Date.now(),
}) {
	rmSync(outputDir, { recursive: true, force: true });
	mkdirSync(outputDir, { recursive: true });
	const toolEntries = materializeTools({ tools, outputDir });
	const packageRoot = mkdtempSync(join(dirname(outputDir), ".daemon-package-"));
	let packaged;
	try {
		packaged = targets.flatMap((target) =>
			packageTarget({
				target,
				buildId,
				rawDir,
				outputDir,
				releaseDir,
				windowsSetupPath,
				windowsDesktopPath,
				windowsDesktopAuditPath,
				windowsDesktopFeedDir,
				desktopByTarget,
				skipWindowsSetup,
				packageRoot,
			}),
		);
	} finally {
		rmSync(packageRoot, { recursive: true, force: true });
	}
	const audits = packaged.map((item) => item.audit);
	const bunVersions = [...new Set(audits.map((audit) => audit.bunVersion))];
	if (bunVersions.length !== 1)
		throw new Error("Daemon targets were built with different Bun versions");
	// The published /dl/<buildId>/ directory carries a single metadata document
	// (schema v1). APKs are packaged by deploy/release.mjs after buildApp, so
	// "apps" starts empty and is finalized when the enterprise bundle is assembled.
	const metadata = {
		schemaVersion: 1,
		buildId,
		gitSha,
		createdAt,
		targets: packaged.map((item) => item.metadata),
		apps: [],
		tools: toolEntries,
	};
	assertAsciiArtifactFileNames(metadata);
	for (const target of metadata.targets) {
		for (const entry of target.feed?.files ?? []) {
			if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.file))
				throw new Error("Desktop feed file name must be ASCII: " + entry.file);
		}
	}
	writeFileSync(
		join(outputDir, "metadata.json"),
		`${JSON.stringify(metadata, null, 2)}\n`,
	);
	return metadata;
}
