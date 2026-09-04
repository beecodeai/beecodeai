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
	const rawBinary = join(rawDir, `beecodeai-${definition.raw}${extension}`);
	const rawMetafile = join(rawDir, `beecodeai-${definition.raw}.metafile.json`);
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
	let desktopAudit;
	if (definition.platform === "windows") {
		if (!existsSync(setupPath)) throw new Error(`Windows Setup artifact is required: ${setupPath}`);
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
	} else {
		copyFileSync(join(releaseDir, installerName), join(packageDir, installerName));
	}
	if (definition.platform !== "windows") {
		chmodSync(join(packageDir, binaryName), 0o755);
		chmodSync(join(packageDir, installerName), 0o755);
	}
	copyFileSync(rawMetafile, join(outputDir, "metafile", `${target}.json`));
	const bundleName = definition.archive
		? `${target}.${definition.archive === "tar" ? "tar.gz" : "zip"}`
		: undefined;
	const bundlePath = bundleName ? join(outputDir, bundleName) : undefined;
	if (bundlePath) {
		packageArchive({
			archive: definition.archive,
			packageDir,
			output: bundlePath,
			files: [binaryName, installerName],
		});
	}
	const desktop = definition.platform === "windows"
		? {
			file: "beecodeai-desktop.exe",
			sha256: desktopAudit.desktop.sha256,
			size: desktopAudit.desktop.fileSize,
			...(desktopAudit.toolchain ? { toolchain: desktopAudit.toolchain } : {}),
		}
		: undefined;
	return {
		audit: {
			...audit,
			target,
			platform: definition.platform,
			architecture: definition.architecture,
			...(desktopAudit ? { desktop: desktopAudit } : {}),
		},
		manifest: {
			target,
			platform: definition.platform,
			architecture: definition.architecture,
			binary: {
				file: binaryName,
				sha256: audit.sha256,
				size: statSync(rawBinary).size,
			},
			...(bundlePath
				? { bundle: { file: bundleName, sha256: sha256(bundlePath), size: statSync(bundlePath).size } }
				: {}),
			...(definition.platform === "windows"
				? {
					desktop,
					setup: {
						file: installerName,
						sha256: sha256(setupPath),
						size: statSync(setupPath).size,
					},
				}
				: {}),
			metafile: `metafile/${target}.json`,
			audit: "audit.json",
		},
	};
}

export function packageDaemonArtifacts({
	buildId,
	gitSha,
	rawDir,
	outputDir,
	releaseDir,
	targets,
	runtimeManifest,
	windowsSetupPath,
	windowsDesktopPath,
	windowsDesktopAuditPath,
}) {
	rmSync(outputDir, { recursive: true, force: true });
	mkdirSync(join(outputDir, "metafile"), { recursive: true });
	const packageRoot = mkdtempSync(join(dirname(outputDir), ".daemon-package-"));
	let packaged;
	try {
		packaged = targets.map((target) =>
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
	const manifest = {
		schemaVersion: 2,
		buildId,
		gitSha,
		bunVersion: bunVersions[0],
		runtimeManifest,
		runtimeManifestSha256: createHash("sha256")
			.update(JSON.stringify(runtimeManifest))
			.digest("hex"),
		targets: packaged.map((item) => item.manifest),
	};
	writeFileSync(
		join(outputDir, "audit.json"),
		`${JSON.stringify({ buildId, targets: audits }, null, 2)}\n`,
	);
	writeFileSync(
		join(outputDir, "manifest.json"),
		`${JSON.stringify(manifest, null, 2)}\n`,
	);
	return manifest;
}
