import { createHash } from "node:crypto";
import {
	chmodSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

export const DAEMON_TARGETS = Object.freeze({
	"linux-x64": { raw: "linux-x64", platform: "linux", architecture: "x64" },
	"linux-arm64": { raw: "linux-arm64", platform: "linux", architecture: "arm64" },
	"windows-x64": { raw: "windows-x64", platform: "windows", architecture: "x64" },
	"macos-x64": { raw: "darwin-x64", platform: "macos", architecture: "x64" },
	"macos-arm64": { raw: "darwin-arm64", platform: "macos", architecture: "arm64" },
});

export function targetDefinition(target) {
	const definition = DAEMON_TARGETS[target];
	if (!definition) throw new Error("Unsupported daemon target: " + target);
	return definition;
}

/** 磁盘文件名只允许 ASCII；中文名只用于下载响应 displayName。 */
export const ARTIFACT_FILE_NAME_PATTERN = /^[A-Za-z0-9._-]+$/;

export function daemonFileName(target) {
	const definition = targetDefinition(target);
	return (
		"beecodeai-" +
		definition.platform +
		"-" +
		definition.architecture +
		(definition.platform === "windows" ? ".exe" : "")
	);
}

export function desktopFileName(target) {
	const definition = targetDefinition(target);
	if (definition.platform === "windows")
		throw new Error("Windows desktop is packaged inside Setup/nupkg");
	return "beecodeai-desktop-" + definition.platform + "-" + definition.architecture;
}

export function assertAsciiArtifactFileNames(metadata) {
	for (const entry of metadata.files ?? []) {
		if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.file))
			throw new Error("Artifact file name must be ASCII: " + entry.file);
	}
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function fileEntry(file, kind, fields = {}) {
	return {
		// metadata.files[].file 是 /dl/<buildId>/ 下的文件名，不是构建机上的绝对路径。
		file: basename(file),
		kind,
		...fields,
		sha256: sha256(file),
		size: statSync(file).size,
	};
}

/**
 * 组装 /dl 的 build 目录：13 个物理制品 + metadata.json。
 * 不再打 tar/zip，也不发布 tea；daemon 和 desktop 都是裸文件。
 */
export function packageDaemonArtifacts({
	buildId,
	gitSha,
	rawDir,
	outputDir,
	targets,
	desktopByTarget,
	windowsDesktop,
	appPath,
	createdAt = Date.now(),
}) {
	rmSync(outputDir, { recursive: true, force: true });
	mkdirSync(outputDir, { recursive: true });
	const files = [];
	const byName = new Map();
	const add = (entry) => {
		if (byName.has(entry.file))
			throw new Error("Duplicate artifact file: " + entry.file);
		byName.set(entry.file, entry);
		files.push(entry);
	};

	for (const target of targets) {
		const definition = targetDefinition(target);
		const rawName =
			"beecodeai-" + definition.raw + (definition.platform === "windows" ? ".exe" : "");
		const rawBinary = join(rawDir, rawName);
		if (!existsSync(rawBinary)) throw new Error("Missing daemon binary: " + rawBinary);

		const daemonName = daemonFileName(target);
		const daemonPath = join(outputDir, daemonName);
		copyFileSync(rawBinary, daemonPath);
		if (definition.platform !== "windows") chmodSync(daemonPath, 0o755);
		add(
			fileEntry(daemonPath, "daemon", {
				platform: definition.platform,
				arch: definition.architecture,
				format: "raw",
			}),
		);

		if (definition.platform === "linux" || definition.platform === "macos") {
			const desktop = desktopByTarget?.[target];
			if (!desktop?.binaryPath)
				throw new Error("Missing desktop binary for " + target);
			const name = desktopFileName(target);
			const destination = join(outputDir, name);
			copyFileSync(desktop.binaryPath, destination);
			chmodSync(destination, 0o755);
			add(
				fileEntry(destination, "desktop", {
					platform: definition.platform,
					arch: definition.architecture,
					format: "raw",
				}),
			);
		}
	}

	const windowsTarget = targets.includes("windows-x64");
	if (windowsTarget && windowsDesktop) {
		const setupName = "beecodeai-setup-windows-x64.exe";
		const setupPath = join(outputDir, setupName);
		copyFileSync(windowsDesktop.setupPath, setupPath);
		add(
			fileEntry(setupPath, "setup", {
				platform: "windows",
				arch: "x64",
				format: "exe",
				displayName: "艺爪编程安装程序-" + buildId + ".exe",
			}),
		);

		const feedDir = windowsDesktop.feedDir;
		const feedName = "releases.windows.json";
		const feedSource = join(feedDir, feedName);
		if (!existsSync(feedSource))
			throw new Error("Windows feed is missing: " + feedSource);
		const feed = JSON.parse(readFileSync(feedSource, "utf8"));
		const nupkgName = feed?.FileName;
		if (typeof nupkgName !== "string" || !nupkgName)
			throw new Error("Windows feed is missing FileName");
		if (!nupkgName.endsWith("-full.nupkg"))
			throw new Error("Windows update package must end with -full.nupkg: " + nupkgName);
		if (!nupkgName.includes(buildId))
			throw new Error("Windows update package must include buildId: " + nupkgName);

		const feedPath = join(outputDir, feedName);
		copyFileSync(feedSource, feedPath);
		add(
			fileEntry(feedPath, "feed", {
				platform: "windows",
				arch: "x64",
				format: "json",
				channel: "windows",
			}),
		);

		const nupkgSource = join(feedDir, nupkgName);
		if (!existsSync(nupkgSource))
			throw new Error("Windows update package is missing: " + nupkgSource);
		const nupkgPath = join(outputDir, nupkgName);
		copyFileSync(nupkgSource, nupkgPath);
		add(
			fileEntry(nupkgPath, "update", {
				platform: "windows",
				arch: "x64",
				format: "nupkg",
				channel: "windows",
			}),
		);
	}

	if (appPath) {
		const appName = "beecodeai-app-android.apk";
		const appDestination = join(outputDir, appName);
		copyFileSync(appPath, appDestination);
		add(
			fileEntry(appDestination, "app", {
				platform: "android",
				arch: "universal",
				format: "apk",
				displayName: "艺爪编程-正式版-" + buildId + ".apk",
			}),
		);
	}

	const metadata = {
		schemaVersion: 2,
		buildId,
		gitSha,
		createdAt,
		files,
	};
	assertAsciiArtifactFileNames(metadata);
	const feed = files.find((entry) => entry.kind === "feed");
	if (feed) {
		const document = JSON.parse(readFileSync(join(outputDir, feed.file), "utf8"));
		if (!files.some((entry) => entry.file === document.FileName))
			throw new Error("feed FileName is not in metadata.files: " + document.FileName);
	}
	writeFileSync(
		join(outputDir, "metadata.json"),
		JSON.stringify(metadata, null, 2) + "\n",
	);
	return metadata;
}
