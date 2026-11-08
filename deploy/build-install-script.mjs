import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { NAMESPACE, REGISTRY, imageSpec, localImageRef } from "./images.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/**
 * 生成一键安装器，并把离线包根目录要用的两个独立工具放进 deploy-assets。
 *
 * 组件安装器已下线：这里不再组装 base64 payload、不再渲染 install.sh。release.mjs 仍然从
 * build/deploy-assets 取 README.md、cleanup-server-images.sh（deploy/installer）与 backup/（deploy/backup）三样。
 */
export function buildInstallScript(context) {
	const installerDir = join(repoRoot, "deploy", "installer");
	const backupDir = join(repoRoot, "deploy", "backup");
	const assetsDir = join(context.buildDir, "deploy-assets");
	const output = join(context.buildDir, "install-quick.sh");
	rmSync(assetsDir, { recursive: true, force: true });
	mkdirSync(assetsDir, { recursive: true });

	for (const name of ["README.md", "cleanup-server-images.sh"]) {
		const from = join(installerDir, name);
		if (!existsSync(from)) throw new Error("installer asset is missing: " + from);
		cpSync(from, join(assetsDir, name), { recursive: true });
	}
	// 备份只是参考脚本（deploy/backup），随包放置，不安装、不注册服务。
	if (!existsSync(join(backupDir, "backup.sh"))) throw new Error("backup asset is missing: " + backupDir);
	cpSync(backupDir, join(assetsDir, "backup"), { recursive: true });
	chmodSync(join(assetsDir, "cleanup-server-images.sh"), 0o755);

	const registry = REGISTRY + "/" + NAMESPACE;
	const quickTemplate = readFileSync(join(installerDir, "install-quick.sh"), "utf8");
	const quickRendered = quickTemplate
		.replaceAll("__BUILD_ID__", context.buildId)
		.replaceAll("__IMAGE_REGISTRY__", registry)
		.replaceAll("__POSTGRES_IMAGE__", localImageRef(imageSpec("postgres"), context.buildId))
		.replaceAll("__MEILISEARCH_IMAGE__", localImageRef(imageSpec("meilisearch"), context.buildId));
	const leftover = quickRendered.match(/__[A-Z_]+__/g);
	if (leftover) throw new Error("install-quick.sh placeholder was not replaced: " + [...new Set(leftover)].join(", "));
	writeFileSync(output, quickRendered);
	chmodSync(output, 0o755);
	return output;
}
