import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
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

/** 与 deploy/android-runtime/build-assemble.mjs 的 runtime.tar.zst 保持一致：高等级 + 64 MiB 窗口。 */
export const ZSTD_ARGS = Object.freeze(["-q", "-T0", "--ultra", "-22", "--long=26"]);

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
		if (!ARTIFACT_FILE_NAME_PATTERN.test(entry.storedFile))
			throw new Error("Stored artifact file name must be ASCII: " + entry.storedFile);
	}
}

function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha256Buffer(buffer) {
	return createHash("sha256").update(buffer).digest("hex");
}

/** 原始路径 + 磁盘对象名；storedSize 只用于展示。 */
function stored(sourcePath, storedPath) {
	return {
		sourcePath,
		storedPath,
		storedFile: basename(storedPath),
		storedSize: statSync(storedPath).size,
	};
}

/**
 * 未压缩的二进制：高等级 zstd，服务和镜像读的时候解压。
 * 存储名由清单下载名派生，不能用源 basename——四个桌面程序的源文件都叫 beecodeai-desktop。
 */
function storeZstd(sourcePath, outputDir, storedFileName) {
	const storedPath = join(outputDir, storedFileName);
	execFileSync("zstd", [...ZSTD_ARGS, "-f", "-o", storedPath, sourcePath], { stdio: "inherit" });
	// 构建时对实际产物做还原校验：解压回来必须和打包前逐字节一致。
	// 输出重定向到文件而不是收集到内存：execFileSync 默认 1 MiB 缓冲，上百 MB 会 ENOBUFS。
	const restoredPath = storedPath + ".verify";
	const restoredFd = openSync(restoredPath, "w");
	try {
		execFileSync("zstd", ["-dc", storedPath], { stdio: ["ignore", restoredFd, "inherit"] });
	} finally {
		closeSync(restoredFd);
	}
	try {
		if (sha256(restoredPath) !== sha256(sourcePath)) {
			throw new Error("zstd 还原校验失败: " + storedFileName);
		}
	} finally {
		rmSync(restoredPath, { force: true });
	}
	return stored(sourcePath, storedPath);
}

/**
 * Windows 安装程序对外全程是 ZIP：构建产物、CDN、下载地址同名。
 * ZIP 里的条目名必须是安装脚本预期的 EXE 名，不跟构建机的源 basename 走。
 */
function storeZip(sourcePath, outputDir, storedFileName, entryName) {
	const storedPath = join(outputDir, storedFileName);
	const staged = join(outputDir, entryName);
	copyFileSync(sourcePath, staged);
	try {
		execFileSync("zip", ["-9", "-q", "-j", storedPath, staged], { stdio: "inherit" });
		// ZIP 的清单哈希对应 ZIP 本身；这里再解出 EXE 对照打包前原件。
		const extractedPath = storedPath + ".verify";
		const extractedFd = openSync(extractedPath, "w");
		try {
			execFileSync("unzip", ["-p", storedPath, entryName], {
				stdio: ["ignore", extractedFd, "inherit"],
			});
		} finally {
			closeSync(extractedFd);
		}
		try {
			if (sha256(extractedPath) !== sha256(sourcePath)) {
				throw new Error("ZIP 还原校验失败: " + storedFileName);
			}
		} finally {
			rmSync(extractedPath, { force: true });
		}
	} finally {
		rmSync(staged, { force: true });
	}
	return stored(sourcePath, storedPath);
}

/** 已经是压缩容器的制品（nupkg、APK）原样放，不再套一层。 */
function storeRaw(sourcePath, outputDir) {
	const storedPath = join(outputDir, basename(sourcePath));
	copyFileSync(sourcePath, storedPath);
	return stored(sourcePath, storedPath);
}

function fileEntry(file, storedArtifact, kind, fields = {}) {
	// sha256/size 永远对应 /dl 实际返回的字节：file 与 storedFile 同名时（ZIP、nupkg、APK）
	// 就是盘上对象；不同名时（.zst）是解压后的原件。
	const digestSource =
		file === storedArtifact.storedFile ? storedArtifact.storedPath : storedArtifact.sourcePath;
	return {
		file,
		kind,
		...fields,
		sha256: sha256(digestSource),
		size: statSync(digestSource).size,
		storedFile: storedArtifact.storedFile,
		storedSize: storedArtifact.storedSize,
		storedSha256: sha256(storedArtifact.storedPath),
	};
}

/**
 * 组装 /dl 的 build 目录：13 个运行期制品 + metadata.json。
 * 每个制品都登记 file（下载名）和 storedFile（盘上对象名）：接入器与桌面程序存 .zst，
 * Windows 安装程序存 .zip，nupkg 和两个 APK 已经是压缩容器，原样存。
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

		const daemonFile = daemonFileName(target);
		const daemonStored = storeZstd(rawBinary, outputDir, daemonFile + ".zst");
		add(
			fileEntry(daemonFile, daemonStored, "daemon", {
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
			const desktopStored = storeZstd(desktop.binaryPath, outputDir, name + ".zst");
			add(
				fileEntry(name, desktopStored, "desktop", {
					platform: definition.platform,
					arch: definition.architecture,
					format: "raw",
				}),
			);
		}
	}

	const windowsTarget = targets.includes("windows-x64");
	if (windowsTarget && windowsDesktop) {
		// file 与 storedFile 都是 .zip：下载名和盘上对象同名，sha256/size 也对应 ZIP。
		const setupName = "beecodeai-setup-windows-x64.zip";
		const setupStored = storeZip(
			windowsDesktop.setupPath,
			outputDir,
			setupName.replace(/\.exe$/i, ".zip"),
			setupName.replace(/\.zip$/i, ".exe"),
		);
		add(
			fileEntry(setupName, setupStored, "setup", {
				platform: "windows",
				arch: "x64",
				format: "zip",
				displayName: "艺爪编程安装程序-" + buildId + ".zip",
			}),
		);

		const feedDir = windowsDesktop.feedDir;
		const feedName = "releases.windows.json";
		const feedSource = join(feedDir, feedName);
		if (!existsSync(feedSource))
			throw new Error("Windows feed is missing: " + feedSource);
		const feedDocument = JSON.parse(readFileSync(feedSource, "utf8"));
		const nupkgName = feedDocument?.FileName;
		if (typeof nupkgName !== "string" || !nupkgName)
			throw new Error("Windows feed is missing FileName");
		if (!nupkgName.endsWith("-full.nupkg"))
			throw new Error("Windows update package must end with -full.nupkg: " + nupkgName);
		if (!nupkgName.includes(buildId))
			throw new Error("Windows update package must include buildId: " + nupkgName);

		const feedStored = storeRaw(feedSource, outputDir);
		add(
			fileEntry(feedName, feedStored, "feed", {
				platform: "windows",
				arch: "x64",
				format: "json",
				channel: "windows",
			}),
		);

		const nupkgSource = join(feedDir, nupkgName);
		if (!existsSync(nupkgSource))
			throw new Error("Windows update package is missing: " + nupkgSource);
		const nupkgStored = storeRaw(nupkgSource, outputDir);
		add(
			fileEntry(nupkgName, nupkgStored, "update", {
				platform: "windows",
				arch: "x64",
				format: "nupkg",
				channel: "windows",
			}),
		);
	}

	if (appPath) {
		const appName = "beecodeai-app-android.apk";
		const appStored = storeRaw(appPath, outputDir);
		add(
			fileEntry(appName, appStored, "app", {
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
	const feedEntry = files.find((entry) => entry.kind === "feed");
	if (feedEntry) {
		const document = JSON.parse(readFileSync(join(outputDir, feedEntry.file), "utf8"));
		if (!files.some((entry) => entry.file === document.FileName))
			throw new Error("feed FileName is not in metadata.files: " + document.FileName);
	}
	writeFileSync(
		join(outputDir, "metadata.json"),
		JSON.stringify(metadata, null, 2) + "\n",
	);
	return metadata;
}
