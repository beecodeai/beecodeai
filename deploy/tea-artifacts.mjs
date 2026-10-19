import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";

/**
 * tea 0.16.0 制品的唯一真源：版本、各 daemon 目标文件名与 sha256。
 *
 * 构建期下载并强校验 sha256，把二进制放进 /dl/<buildId>/ 并在 metadata.json
 * 增加 tools[]；daemon 缺失 tea 时按 metadata 里对应平台/架构下载同一份制品。
 * 版本固定 0.16.0，禁止 latest/其它版本。
 */

export const TEA_VERSION = "0.16.0";
export const TEA_DOWNLOAD_BASE = "https://dl.gitea.com/tea/0.16.0";

export const TEA_ASSETS = Object.freeze({
	"linux-x64": {
		platform: "linux",
		arch: "x64",
		file: "tea-0.16.0-linux-amd64",
		sha256: "9c142c8a0b31485eea2387031c1c404f12b7141075eb4ffbd7ced49441590636",
	},
	"linux-arm64": {
		platform: "linux",
		arch: "arm64",
		file: "tea-0.16.0-linux-arm64",
		sha256: "0e14a036322eeb1fc55e266acafeb8490e523ed99f9232034ae74861e2339879",
	},
	"windows-x64": {
		platform: "windows",
		arch: "x64",
		file: "tea-0.16.0-windows-amd64.exe",
		sha256: "3f42442c77ed8fee218186376cb2bfdfc52a4d2d5ecbf08c5552a290d3d08fdd",
	},
	"macos-x64": {
		platform: "macos",
		arch: "x64",
		file: "tea-0.16.0-darwin-amd64",
		sha256: "792fd7866a79ebb74d6cdbc01af0d8263e1814a0354911cf1e210fbec16f5bfb",
	},
	"macos-arm64": {
		platform: "macos",
		arch: "arm64",
		file: "tea-0.16.0-darwin-arm64",
		sha256: "f7f70f57dac1616d17edc0d010469648222642bf3462e09c05bca26b38f3dfdb",
	},
});

export function sha256File(path) {
	return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function teaToolMetadata(target, assets = TEA_ASSETS) {
	const asset = assets[target];
	if (!asset) throw new Error("Unsupported tea target: " + target);
	return {
		tool: "tea",
		version: TEA_VERSION,
		platform: asset.platform,
		arch: asset.arch,
		file: asset.file,
		sha256: asset.sha256,
	};
}

/**
 * 下载（或复用已缓存的）tea 二进制到 outputDir，返回 metadata.tools 条目。
 * fetchImpl 可替换以便单测不联网；已存在且 sha256 正确的文件直接复用。
 */
export async function downloadTeaArtifacts({
	outputDir,
	targets,
	assets = TEA_ASSETS,
	fetchImpl = fetch,
} = {}) {
	if (!outputDir) throw new Error("downloadTeaArtifacts requires outputDir");
	mkdirSync(outputDir, { recursive: true });
	const tools = [];
	for (const target of targets ?? Object.keys(assets)) {
		const asset = assets[target];
		if (!asset) throw new Error("Unsupported tea target: " + target);
		const outputPath = join(outputDir, asset.file);
		if (existsSync(outputPath) && sha256File(outputPath) === asset.sha256) {
			tools.push({ ...teaToolMetadata(target, assets), size: statSync(outputPath).size });
			continue;
		}
		const response = await fetchImpl(TEA_DOWNLOAD_BASE + "/" + asset.file);
		if (!response.ok)
			throw new Error(
				"Failed to download tea " + target + ": HTTP " + response.status,
			);
		const bytes = Buffer.from(await response.arrayBuffer());
		const digest = createHash("sha256").update(bytes).digest("hex");
		if (digest !== asset.sha256)
			throw new Error("tea artifact sha256 mismatch: " + target);
		writeFileSync(outputPath, bytes);
		chmodSync(outputPath, 0o755);
		tools.push({ ...teaToolMetadata(target, assets), size: bytes.length });
	}
	return tools;
}

export function assertTeaToolsComplete(tools) {
	const byKey = new Map(
		(tools ?? []).map((entry) => [entry.platform + "-" + entry.arch, entry]),
	);
	for (const [target, asset] of Object.entries(TEA_ASSETS)) {
		const found = byKey.get(asset.platform + "-" + asset.arch);
		if (!found) throw new Error("metadata.json is missing tea tool: " + target);
		if (found.tool !== "tea" || found.version !== TEA_VERSION)
			throw new Error("tea tool version mismatch: " + target);
	}
}
