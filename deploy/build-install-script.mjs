import {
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
import { NAMESPACE, REGISTRY, imageSpec, localImageRef } from "./images.mjs";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

/** 失败码的唯一来源；见 deploy/installer/error-codes.txt。 */
function readErrorCodes(installerDir) {
	const file = join(installerDir, "error-codes.txt");
	if (!existsSync(file)) throw new Error("installer asset is missing: " + file);
	const codes = new Set();
	for (const raw of readFileSync(file, "utf8").split("\n")) {
		const line = raw.trim();
		if (line === "" || line.startsWith("#")) continue;
		const code = line.split(/\s+/)[0];
		if (!/^[a-z][a-z0-9]*\.[a-z][a-z0-9_]*$/.test(code))
			throw new Error("invalid error code: " + code);
		if (codes.has(code)) throw new Error("duplicate error code: " + code);
		codes.add(code);
	}
	if (codes.size === 0) throw new Error("error-codes.txt is empty");
	return codes;
}

/**
 * 安装器的码必须是字面量且来自码表；只有运行时动态取值的地方（fail 转发、
 * wait_ready 的阶段、守护进程的 DAEMON_CODE）用变量。注释行不参与校验。
 */
export function assertErrorCodes(template, codes, label = "install-quick.sh") {
	for (const line of template.split("\n")) {
		const trimmed = line.trim();
		if (trimmed.startsWith("#")) continue;
		if (/\bfail\s+"(?!\$)/.test(line))
			throw new Error(label + " has a fail call without error code");
		for (const m of line.matchAll(/\b(?:fail|report_failure)\s+([^\s;]+)/g)) {
			const arg = m[1];
			if (arg.startsWith('"$') || arg.startsWith("$")) continue;
			const code = arg.replace(/^"/, "");
			if (!codes.has(code))
				throw new Error(label + " uses unknown error code: " + code);
		}
	}
}

/**
 * 主模板里的组装标记：构建时按顺序替换成 deploy/installer 下的对应文件。
 * 被内联的文件只放定义（函数、全局初值），所有可执行流程留在主模板原位。
 */
export const INCLUDES = Object.freeze([
	{ marker: "# __INCLUDE_JSON_LIB__", file: "json.sh", title: "json_get：纯 bash JSON 解析" },
	{ marker: "# __INCLUDE_REPORT__", file: "report.sh", title: "上报与失败处理" },
	{ marker: "# __INCLUDE_INSTALL_DOCKER__", file: "install-docker.sh", title: "容器引擎安装" },
	{ marker: "# __INCLUDE_COMPOSE_STACK__", file: "compose-stack.sh", title: "镜像引用、compose 生成与起服务" },
	{ marker: "# __INCLUDE_DAEMON_INSTALL__", file: "daemon-install.sh", title: "本机守护进程安装" },
]);

/** 读出全部内联源文件，按 marker 索引；构建与测试共用，避免各自维护一份清单。 */
export function readIncludeSources(installerDir) {
	const sources = {};
	for (const include of INCLUDES) {
		const file = join(installerDir, include.file);
		if (!existsSync(file)) throw new Error("installer asset is missing: " + file);
		sources[include.marker] = readFileSync(file, "utf8");
	}
	return sources;
}

/**
 * 把主模板渲染成最终安装脚本：先内联各源文件，再替换构建期占位符。
 * 构建与测试共用这一个函数，避免两套组装逻辑。
 */
export function renderInstallScript(template, values) {
	let rendered = template;
	for (const include of INCLUDES) {
		if (!template.includes(include.marker))
			throw new Error("install-quick.sh is missing the include marker: " + include.marker);
		const source = values.includes?.[include.marker];
		if (typeof source !== "string")
			throw new Error("include source is missing: " + include.file);
		const body = source.replace(/^#![^\n]*\n/, "");
		if (body.trim() === "") throw new Error("deploy/installer/" + include.file + " is empty");
		rendered = rendered.replaceAll(
			include.marker,
			// 用函数替换：源文件里有 $'…' 等序列，字符串替换会被当成 $ 模式展开。
			() =>
				"# ---- " + include.title + "（deploy/installer/" + include.file + "，构建时内联）----\n" + body,
		);
	}
	rendered = rendered
		.replaceAll("__INSTALL_API_ORIGIN__", values.origin)
		.replaceAll("__BUILD_ID__", values.buildId)
		.replaceAll("__IMAGE_REGISTRY__", values.registry)
		.replaceAll("__POSTGRES_IMAGE__", values.postgresImage)
		.replaceAll("__MEILISEARCH_IMAGE__", values.meilisearchImage);
	const leftover = rendered.match(/__[A-Z_]+__/g);
	if (leftover)
		throw new Error(
			"install-quick.sh placeholder was not replaced: " + [...new Set(leftover)].join(", "),
		);
	return rendered;
}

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
	if (!existsSync(join(backupDir, "backup.sh")))
		throw new Error("backup asset is missing: " + backupDir);
	cpSync(backupDir, join(assetsDir, "backup"), { recursive: true });
	chmodSync(join(assetsDir, "cleanup-server-images.sh"), 0o755);

	const registry = REGISTRY + "/" + NAMESPACE;
	const quickTemplate = readFileSync(join(installerDir, "install-quick.sh"), "utf8");
	const codes = readErrorCodes(installerDir);
	assertErrorCodes(quickTemplate, codes);
	const sources = readIncludeSources(installerDir);
	for (const include of INCLUDES) assertErrorCodes(sources[include.marker], codes, include.file);

	// 上报地址：显式环境变量 > prod 默认站点 > 非 prod 构建为空（不上报）。
	const origin =
		process.env.BEECODEAI_INSTALL_API_ORIGIN ??
		(context.deployment === "prod"
			? "https://code.ezboti.com"
			: context.deployment === "qa"
				? "https://code-qa.ezboti.com"
				: "");

	const quickRendered = renderInstallScript(quickTemplate, {
		origin,
		buildId: context.buildId,
		registry,
		postgresImage: localImageRef(imageSpec("postgres"), context.buildId),
		meilisearchImage: localImageRef(imageSpec("meilisearch"), context.buildId),
		includes: sources,
	});
	writeFileSync(output, quickRendered);
	chmodSync(output, 0o755);
	return output;
}
