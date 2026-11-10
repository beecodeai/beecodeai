import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

/** 发布/在线安装使用的镜像仓库。 */
export const REGISTRY = process.env.TCR_REGISTRY || "ccr.ccs.tencentyun.com";
export const NAMESPACE = process.env.TCR_NAMESPACE || "beecodeai";

/** Meilisearch 版本唯一来源：deploy/meilisearch-android/version.txt。 */
const MEILISEARCH_VERSION = readFileSync(
	new URL("./meilisearch-android/version.txt", import.meta.url),
	"utf8",
).trim();
if (!/^v\d+\.\d+\.\d+$/.test(MEILISEARCH_VERSION)) {
	throw new Error("meilisearch version 非法: " + MEILISEARCH_VERSION);
}

/**
 * 唯一镜像目录。ref/tag 是我们自己的名字；source 只用于从上游拉取。
 * 归档名显式写在这里，不靠字符串推导，避免 server 等例外规则散落。
 */
export const IMAGES = Object.freeze([
	{
		key: "server",
		ref: "beecodeai-server",
		tag: null,
		source: null,
		archive: "beecodeai-server.docker",
	},
	{
		key: "postgres",
		ref: "postgres",
		tag: "17.11-bookworm",
		source: "docker.io/library/postgres:17.11-bookworm",
		archive: "postgres-17.11-bookworm.docker",
	},
	{
		key: "meilisearch",
		ref: "meilisearch",
		tag: MEILISEARCH_VERSION,
		source: "docker.io/getmeili/meilisearch:" + MEILISEARCH_VERSION,
		archive: "meilisearch-" + MEILISEARCH_VERSION + ".docker",
	},
]);

export function imageSpec(key) {
	const spec = IMAGES.find((entry) => entry.key === key);
	if (!spec) throw new Error("unknown image: " + key);
	return spec;
}

export function imageTag(spec, buildId) {
	if (spec.key === "server") {
		if (!buildId) throw new Error("server image requires buildId");
		return buildId;
	}
	if (!spec.tag) throw new Error("image tag is missing: " + spec.ref);
	return spec.tag;
}

/** 不带 registry 的名字：离线 docker load 后、compose 离线态使用。 */
export function localImageRef(spec, buildId) {
	return spec.ref + ":" + imageTag(spec, buildId);
}

/** 在线安装/推送使用的完整名字。 */
export function registryImageRef(spec, buildId, registry = REGISTRY, namespace = NAMESPACE) {
	return registry + "/" + namespace + "/" + localImageRef(spec, buildId);
}

export function sha256(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/**
 * 校验 docker 归档确实包含 manifest.json 引用的全部 blob。
 * docker save / buildx type=docker 理论上应完整；这里挡住静默残缺的归档。
 */
export function assertImageArchiveComplete(path, image, spawn = spawnSync) {
	const list = spawn("tar", ["-tf", path], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (list.error) throw list.error;
	if (list.status !== 0)
		throw new Error(
			"cannot read image archive for " + image + ": " + String(list.stderr || "").trim(),
		);
	const entries = new Set(
		String(list.stdout || "")
			.split("\n")
			.map((line) => line.replace(/\r$/, ""))
			.filter(Boolean),
	);
	const manifestRead = spawn("tar", ["-xOf", path, "manifest.json"], {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	if (manifestRead.error) throw manifestRead.error;
	if (manifestRead.status !== 0 || !manifestRead.stdout)
		throw new Error("image archive is missing manifest.json: " + path);
	let manifest;
	try {
		manifest = JSON.parse(manifestRead.stdout);
	} catch {
		throw new Error("image archive has invalid manifest.json: " + path);
	}
	const required = new Set();
	for (const item of Array.isArray(manifest) ? manifest : []) {
		if (item?.Config) required.add(item.Config);
		for (const layer of item?.Layers ?? []) required.add(layer);
	}
	if (required.size === 0)
		throw new Error("image archive references no blobs in manifest.json: " + path);
	const missing = [...required].filter((entry) => !entries.has(entry));
	if (missing.length > 0)
		throw new Error(
			"image archive is incomplete for " + image + ": missing " + missing[0],
		);
}
