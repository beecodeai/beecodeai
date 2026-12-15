import { spawnSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
	IMAGES,
	assertImageArchiveComplete,
	imageSpec,
	localImageRef,
	sha256,
} from "./images.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const buildIdPattern = /^\d{14}-[0-9a-f]{12}$/;

export const IMAGE_ARTIFACTS = Object.freeze(
	IMAGES.filter((spec) => spec.key !== "server").map((spec) => ({
		file: spec.archive,
		image: localImageRef(spec, ""),
		spec,
	})),
);

function run(cmd, args, options = {}) {
	const result = spawnSync(cmd, args, { cwd: repoRoot, stdio: "inherit", ...options });
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error(cmd + " " + args.join(" ") + " failed (exit " + result.status + ")");
}

function readJson(path) {
	return JSON.parse(readFileSync(path, "utf8"));
}

function assertFile(path, label, hint) {
	if (!existsSync(path) || !statSync(path).isFile())
		throw new Error(label + " is required: " + path + (hint ? `（${hint}）` : ""));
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

function validateMetadata(artifactsDir, buildId) {
	const metadata = readJson(join(artifactsDir, "metadata.json"));
	if (metadata.schemaVersion !== 2)
		throw new Error("metadata.json schemaVersion must be 2");
	if (metadata.buildId !== buildId)
		throw new Error("metadata.json buildId does not match build-info.json");
	if (!Array.isArray(metadata.files))
		throw new Error("metadata.json files must be an array");
	// 运行期必须齐 13 条；主机版 APK（app-server）是可选的第二条阶段产物，
	// 有就必须恰好 1 条，下面按条目逐个校验文件、sha256 与大小。
	const runtimeFiles = metadata.files.filter((entry) => entry.kind !== "app-server");
	const appServerFiles = metadata.files.filter((entry) => entry.kind === "app-server");
	if (runtimeFiles.length !== 13)
		throw new Error("metadata.json must contain 13 runtime files");
	if (appServerFiles.length > 1)
		throw new Error("metadata.json has duplicate app-server entries");
	const names = new Set();
	for (const entry of metadata.files) {
		if (!entry.file || names.has(entry.file))
			throw new Error("metadata.json has duplicate file: " + entry.file);
		names.add(entry.file);
		const path = join(artifactsDir, entry.storedFile);
		assertFile(path, "artifact " + entry.storedFile);
		if (sha256(path) !== entry.storedSha256)
			throw new Error("artifact storedSha256 mismatch: " + entry.storedFile);
		if (statSync(path).size !== entry.storedSize)
			throw new Error("artifact storedSize mismatch: " + entry.storedFile);
	}
	const feed = metadata.files.find((entry) => entry.kind === "feed");
	if (!feed) throw new Error("metadata.json is missing the Windows feed");
	const document = readJson(join(artifactsDir, feed.file));
	if (!names.has(document.FileName))
		throw new Error("feed FileName is not in metadata.files: " + document.FileName);
	for (const file of [
		"beecodeai-setup-windows-x64.zip",
		"beecodeai-app-android.apk",
		"beecodeai-windows-x64.exe",
		"beecodeai-linux-x64",
		"beecodeai-linux-arm64",
		"beecodeai-macos-x64",
		"beecodeai-macos-arm64",
		"beecodeai-desktop-linux-x64",
		"beecodeai-desktop-linux-arm64",
		"beecodeai-desktop-macos-x64",
		"beecodeai-desktop-macos-arm64",
	]) {
		if (!names.has(file)) throw new Error("metadata.json is missing " + file);
	}
	return metadata;
}

export function release({
	root = repoRoot,
	distDir = join(root, "dist"),
	buildDir = join(root, "build"),
	quickInstallScriptPath = join(buildDir, "install-quick.sh"),
	readmePath = join(buildDir, "deploy-assets", "README.md"),
	cleanupScriptPath = join(buildDir, "deploy-assets", "cleanup-server-images.sh"),
	backupDir = join(buildDir, "deploy-assets", "backup"),
} = {}) {
	const buildInfoPath = join(distDir, "build-info.json");
	assertFile(buildInfoPath, "dist/build-info.json");
	const { buildId, deployment } = readJson(buildInfoPath);
	if (!buildIdPattern.test(buildId ?? ""))
		throw new Error("Invalid build id: " + buildId);

	const artifactsDir = join(buildDir, "server-artifacts", buildId);
	assertFile(join(artifactsDir, "metadata.json"), "build/server-artifacts/<buildId>/metadata.json");
	const metadata = validateMetadata(artifactsDir, buildId);
	assertFile(quickInstallScriptPath, "build/install-quick.sh");
	assertFile(readmePath, "build/deploy-assets/README.md");
	assertFile(cleanupScriptPath, "build/deploy-assets/cleanup-server-images.sh");
	assertFile(join(backupDir, "backup.sh"), "build/deploy-assets/backup/backup.sh");

	const finalDir = join(distDir, "release", "beecodeai-" + buildId);
	const staging = join(buildDir, ".release-staging-" + buildId);
	rmSync(staging, { recursive: true, force: true });
	mkdirSync(staging, { recursive: true });
	try {
		cpSync(quickInstallScriptPath, join(staging, "install-quick.sh"));
		chmodSync(join(staging, "install-quick.sh"), 0o755);
		// 两个独立运维工具：不再由安装器安装，随包放在根目录直接用。
		cpSync(cleanupScriptPath, join(staging, "cleanup-server-images.sh"));
		chmodSync(join(staging, "cleanup-server-images.sh"), 0o755);
		cpSync(backupDir, join(staging, "backup"), { recursive: true });
		cpSync(readmePath, join(staging, "README.md"));
		chmodSync(join(staging, "README.md"), 0o644);
		// 离线安装包：把要从服务器按需拉的安装器直接放进包里，内网客户不用事后上网找。
		const installersDir = join(staging, "installers");
		mkdirSync(installersDir, { recursive: true });
		const installers = metadata.files.filter(
			(entry) => entry.kind === "setup" || entry.kind === "app-server",
		);
		for (const entry of installers) {
			cpSync(join(artifactsDir, entry.storedFile), join(installersDir, entry.storedFile));
		}
		const hasAppServer = installers.some((entry) => entry.kind === "app-server");
		writeFileSync(
			join(installersDir, "README.md"),
			[
				"# 离线安装包",
				"",
				"Windows：解压 setup ZIP，双击里面的安装程序，按提示装好后粘贴配置码。",
				hasAppServer
					? "安卓主机版：把 APK 传到手机安装，安装后在连接页选「仅配置接入器」并粘贴配置码。"
					: "本次构建没有带安卓主机版 APK（构建时未开 --with-app-server），需要时用开了该选项的构建。",
				"",
				"本目录文件已登记在包根 SHA256SUMS 里。",
				"",
			].join("\n"),
		);

		for (const arch of ["amd64", "arm64"]) {
			const imagesDir = join(staging, "images", arch);
			mkdirSync(imagesDir, { recursive: true });

			const serverArchive = join(buildDir, "beecodeai-server-" + arch + ".docker");
			assertFile(serverArchive, "server archive " + arch, "构建时加 --server-arch all");
			assertImageArchiveComplete(serverArchive, "beecodeai-server:" + buildId + " " + arch);
			cpSync(serverArchive, join(imagesDir, "beecodeai-server.docker"));

			for (const spec of IMAGES.filter((entry) => entry.key !== "server")) {
				const image = localImageRef(spec, buildId);
				run("docker", ["pull", "--platform", "linux/" + arch, spec.source]);
				run("docker", ["tag", spec.source, image]);
				const output = join(imagesDir, spec.archive);
				rmSync(output, { force: true });
				run("docker", ["save", "-o", output, image]);
				assertImageArchiveComplete(output, image);
			}
		}

		const sums = listFiles(staging)
			.map((file) => ({
				rel: relative(staging, file).split(sep).join("/"),
				hash: sha256(file),
			}))
			.sort((left, right) => left.rel.localeCompare(right.rel));
		writeFileSync(
			join(staging, "SHA256SUMS"),
			sums.map((entry) => entry.hash + "  " + entry.rel).join("\n") + "\n",
		);

		rmSync(join(distDir, "release"), { recursive: true, force: true });
		mkdirSync(join(distDir, "release"), { recursive: true });
		cpSync(staging, finalDir, { recursive: true });
	} finally {
		rmSync(staging, { recursive: true, force: true });
	}
	return { buildId, directory: finalDir };
}

function printInstructions(result) {
	console.log("Offline package: " + result.directory);
	console.log("");
	console.log("Verify:");
	console.log("  cd " + result.directory + " && sha256sum -c SHA256SUMS");
	console.log("Install:");
	console.log("  cd " + result.directory + " && ./install-quick.sh");
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
	if (process.argv.length > 2)
		throw new Error("deploy/release.mjs does not accept arguments");
	printInstructions(release());
}
