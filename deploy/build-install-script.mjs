import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	chmodSync,
	cpSync,
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { IMAGES, NAMESPACE, REGISTRY, imageSpec, localImageRef } from "./images.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function runTar(assetsDir, output) {
	const result = spawnSync(
		"tar",
		["-czf", output, "-C", assetsDir, "."],
		{ encoding: null, maxBuffer: 64 * 1024 * 1024 },
	);
	if (result.error) throw result.error;
	if (result.status !== 0)
		throw new Error("tar failed: " + String(result.stderr || "").trim());
}

/** 生成包内 install.sh：模板 + 归一化资产 + base64 tar payload。 */
export function buildInstallScript(context) {
	const source = join(repoRoot, "deploy", "installer");
	const assetsDir = join(context.buildDir, "deploy-assets");
	const output = join(context.buildDir, "install.sh");
	rmSync(assetsDir, { recursive: true, force: true });
	mkdirSync(assetsDir, { recursive: true });

	for (const name of ["README.md", "docker-install.sh", "cleanup-server-images.sh", "components", "backup"]) {
		const from = join(source, name);
		if (!existsSync(from)) throw new Error("installer asset is missing: " + from);
		cpSync(from, join(assetsDir, name), { recursive: true });
	}
	chmodSync(join(assetsDir, "docker-install.sh"), 0o755);
	chmodSync(join(assetsDir, "cleanup-server-images.sh"), 0o755);

	// 离线包里有两个安装器，产物 README 要说清楚；源 README（组件安装器）保持不动。
	appendFileSync(
		join(assetsDir, "README.md"),
		[
			"",
			"## 两个安装器的区别",
			"",
			"本包内有两个安装器，各装各的，**不能装在同一个部署代号上**（容器名与 compose 项目名会撞）：",
			"",
			"- install-quick.sh：一键安装 server + postgres + meilisearch，并在 Linux / macOS 上把本机守护进程一起装好（--no-daemon 可跳过）；不需要 root，装守护进程时会用 sudo；支持 Linux / macOS / WSL2，中文输出带访问地址与登录码。推荐用这个。",
			"- install.sh：组件安装器，能力更全（可加 Gitea / runner / 备份），需要 root，仅 Linux。本说明后面写的都是它。",
			"",
			"两者都按同目录有没有 images/<arch>/ 决定离线 load 还是在线 pull。",
			"",
		].join("\n"),
	);

	const images = IMAGES.map(
		(spec) => localImageRef(spec, context.buildId) + "|" + spec.archive,
	).join("\n");
	const imagesEnv = IMAGES.map((spec) => {
		const key = spec.key.toUpperCase().replaceAll("-", "_") + "_IMAGE";
		return key + "=" + localImageRef(spec, context.buildId);
	}).join("\n");
	const imagesPath = join(assetsDir, "components", "lib", "images.env");
	mkdirSync(dirname(imagesPath), { recursive: true });
	writeFileSync(imagesPath, imagesEnv + "\n");

	const tarPath = join(context.buildDir, ".install-payload.tar.gz");
	runTar(assetsDir, tarPath);
	const payload = readFileSync(tarPath).toString("base64");
	rmSync(tarPath, { force: true });

	const template = readFileSync(join(source, "install.sh"), "utf8");
	if (!template.includes("__PAYLOAD__")) throw new Error("install.sh template has no __PAYLOAD__");
	const registry = REGISTRY + "/" + NAMESPACE;
	const rendered = template
		.replaceAll("__BUILD_ID__", context.buildId)
		.replaceAll("__BUILT_DEPLOYMENT__", context.deployment)
		.replaceAll("__IMAGE_REGISTRY__", registry)
		.replaceAll("__IMAGES__", images)
		.replaceAll("__PAYLOAD__", payload);
	if (rendered.includes("__BUILD_ID__") || rendered.includes("__PAYLOAD__"))
		throw new Error("install.sh template placeholder was not replaced");
	writeFileSync(output, rendered);
	chmodSync(output, 0o755);

	// 一键安装器（独立版）：与组件安装器同一个构建步骤，只替换四个常量。
	const quickTemplate = readFileSync(join(source, "install-quick.sh"), "utf8");
	const quickOutput = join(context.buildDir, "install-quick.sh");
	const quickRendered = quickTemplate
		.replaceAll("__BUILD_ID__", context.buildId)
		.replaceAll("__IMAGE_REGISTRY__", registry)
		.replaceAll("__POSTGRES_IMAGE__", localImageRef(imageSpec("postgres"), context.buildId))
		.replaceAll("__MEILISEARCH_IMAGE__", localImageRef(imageSpec("meilisearch"), context.buildId));
	const leftover = quickRendered.match(/__[A-Z_]+__/g);
	if (leftover) throw new Error("install-quick.sh placeholder was not replaced: " + [...new Set(leftover)].join(", "));
	writeFileSync(quickOutput, quickRendered);
	chmodSync(quickOutput, 0o755);
	return output;
}
