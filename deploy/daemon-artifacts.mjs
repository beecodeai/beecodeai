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

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function runArchive(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, stdio: "inherit" });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(`${command} failed with exit code ${result.status}`);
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
	const installerName =
		definition.platform === "windows" ? "BeeCodeAI-Setup.exe" : "install.sh";
	copyFileSync(rawBinary, join(packageDir, binaryName));
	const setupPath = windowsSetupPath ?? join(releaseDir, installerName);
	const hasSetup = existsSync(setupPath);
	if (windowsSetupPath !== undefined && !hasSetup) {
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
				desktopAudit.setup?.file !== "BeeCodeAI-Setup.exe" ||
				desktopAudit.setup?.sha256 !== sha256(setupPath) ||
				desktopAudit.setup?.fileSize !== setupStats.size
			) {
				throw new Error(`Desktop audit mismatch: ${target}`);
			}
			copyFileSync(setupPath, join(outputDir, installerName));
		}
	} else {
		copyFileSync(join(releaseDir, installerName), join(packageDir, installerName));
	}
	if (definition.platform !== "windows") {
		chmodSync(join(packageDir, binaryName), 0o755);
		chmodSync(join(packageDir, installerName), 0o755);
	}
	const baseAudit = {
		...audit,
		target,
		platform: definition.platform,
		architecture: definition.architecture,
		...(desktopAudit ? { desktop: desktopAudit } : {}),
	};
	// Windows publishes two /dl artifacts with two distinct purposes: the raw
	// daemon exe for the host's in-place replacement (hostSync) and the NSIS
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
			const setupPublished = join(outputDir, installerName);
			entries.push({
				audit: { ...baseAudit, target: `${target}-setup` },
				metadata: {
					target: `${target}-setup`,
					platform: definition.platform,
					arch: definition.architecture,
					file: installerName,
					format: "exe",
					sha256: sha256(setupPublished),
					size: statSync(setupPublished).size,
				},
			});
		}
		return entries;
	}
	const bundleName = archiveName(target, definition);
	const packagedPath = join(outputDir, bundleName);
	packageArchive({
		archive: definition.archive,
		packageDir,
		output: packagedPath,
		files: [binaryName, installerName],
	});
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
	createdAt = Date.now(),
}) {
	rmSync(outputDir, { recursive: true, force: true });
	mkdirSync(outputDir, { recursive: true });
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
	};
	writeFileSync(
		join(outputDir, "metadata.json"),
		`${JSON.stringify(metadata, null, 2)}\n`,
	);
	return metadata;
}
