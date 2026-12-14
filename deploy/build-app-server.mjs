import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	appendAppServerArtifact,
	buildApp,
	commitStagedArtifacts,
	prepareBuild,
	stageArtifactSource,
} from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

/**
 * 手机服务端版（主机版）APK 的独立构建入口。
 *
 * 它要额外的本地运行时资产（Termux 包、Pi 归档、Meilisearch 产物，
 * 放在中国移动云盘、默认同步到本机全局缓存，见 deploy/android-runtime/README.md），
 * 体积与文件数以 deploy/android-runtime/packages.lock.json 为准，所以默认不跟着 build-all 跑。
 *
 * 必须显式二选一，不能默默产出一个「装不了桌面端」的包：
 *   --artifacts <dir>     从已有制品目录重建 APK（目录会先暂存到 build/ 之外，见下）
 *   --without-artifacts   明确产出不含桌面安装的开发包
 *
 * 用法：
 *   node deploy/build-all.mjs --with-app-server --assets-dir ~/.cache/beecodeai/android-runtime   # 发布用，推荐
 *   node deploy/build-app-server.mjs --deployment prod --artifacts <制品目录> [--assets-dir ...]
 *   node deploy/build-app-server.mjs --deployment prod --without-artifacts
 */
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const assetsIndex = argv.indexOf("--assets-dir");
const assetsArg = assetsIndex >= 0 ? argv[assetsIndex + 1] : undefined;
if (assetsArg && assetsArg.startsWith("--")) throw new Error("--assets-dir 需要一个目录");
const assetsDir = assetsArg ? resolve(assetsArg) : undefined;

const artifactsIndex = argv.indexOf("--artifacts");
const artifactsArg = artifactsIndex >= 0 ? argv[artifactsIndex + 1] : undefined;
if (artifactsArg && artifactsArg.startsWith("--")) throw new Error("--artifacts 需要一个目录");
const withoutArtifacts = argv.includes("--without-artifacts");
if (artifactsArg && withoutArtifacts) throw new Error("--artifacts 与 --without-artifacts 只能二选一");
if (!artifactsArg && !withoutArtifacts) {
	throw new Error(
		"必须显式指定 --artifacts <制品目录> 或 --without-artifacts：前者产出可用的主机版，后者只给本地开发",
	);
}

const deployment = parseDeploymentArg(argv);

// 先读制品 buildId 与运行期条目，再把源目录挪到 build/ 之外。
// 顺序不能反：prepareBuild 会清空 build/，--artifacts 指向 build/server-artifacts/<B> 时
// 源目录会被自己删掉（reviewer 指出的 blocking）。
let stagedDir = null;
let runtimeMetadata = null;
let sourceDir = null;
if (artifactsArg) {
	const dir = resolve(artifactsArg);
	sourceDir = dir;
	const metadata = JSON.parse(readFileSync(join(dir, "metadata.json"), "utf8"));
	if (!/^\d{14}-[0-9a-f]{12}$/.test(metadata.buildId ?? "")) {
		throw new Error(`${dir}/metadata.json 的 buildId 不合法`);
	}
	// 必须去掉 app-server：目录可能是发布后的 14 条，原样内嵌会把上一版主机版 APK 的条目
	// 带进新包，/dl 白名单与 status 会认一个已经不存在的旧 APK。
	runtimeMetadata = { ...metadata, files: metadata.files.filter((entry) => entry.kind !== "app-server") };
	stagedDir = stageArtifactSource(dir, { repoRoot, buildId: metadata.buildId });
	// 与制品同 buildId；prepareBuild 会校验 Git 后缀等于 HEAD，跨 commit 直接拒绝。
	process.env.BEECODEAI_BUILD_ID = metadata.buildId;
} else {
	// 明确不要制品：运行时打包跳过 metadata，包内没有桌面安装入口。
	process.env.BEECODEAI_SKIP_ARTIFACTS = "1";
}

let context
try {
	// 发布制品必须从干净提交构建，与 build-all / build-desktop 同一套约定；本地 POC 显式加 --allow-dirty。
	context = prepareBuild({ deployment, requireClean: !argv.includes("--allow-dirty") });
	if (stagedDir && runtimeMetadata) {
		const target = join(context.buildDir, "server-artifacts", context.buildId);
		// 整目录放回（13 个制品 + metadata.json）：只写回 JSON 会让它指向 12 个不存在的文件。
		commitStagedArtifacts(stagedDir, target);
		writeFileSync(join(target, "metadata.json"), JSON.stringify(runtimeMetadata, null, 2) + "\n");
	}

	const appPath = buildApp(context, deployment, { edition: "server", assetsDir });
	if (stagedDir) appendAppServerArtifact(context, appPath);
	console.log(
		`手机服务端版构建完成: ${context.buildId} (${appPath})${stagedDir ? "" : " [无桌面安装]"}`,
	);
} catch (error) {
	// 失败时把暂存目录还回原位置：源目录已经不在 build/ 里了，不能让它随失败消失。
	if (stagedDir && sourceDir && existsSync(stagedDir)) {
		commitStagedArtifacts(stagedDir, sourceDir);
	}
	throw error;
}
