import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { readIncludeSources, renderInstallScript } from "./build-install-script.mjs";

/**
 * macOS 自带 /bin/bash 3.2 在 UTF-8 locale 下会把 `$VAR` 后中文字符的首字节当成
 * 变量名字符（`$VAR（` 实际找的是 `VAR\xef`），set -u 下直接 unbound 退出。
 * Linux 的 bash 4/5 不触发，CI 跑在 Linux 上拦不住，所以只能靠这条断言。
 * 背景见 task 44645。
 */

// 只在 macOS 上执行的脚本；provision / backup 等服务器端脚本不在其列。
// 构建会把 json.sh 内联进最终脚本，所以这里检查渲染后的完整脚本。
const INSTALLER = readFileSync(new URL("./installer/install-quick.sh", import.meta.url), "utf8");
const INCLUDES = readIncludeSources(fileURLToPath(new URL("./installer/", import.meta.url)));

/** 找出紧贴非 ASCII 字符的未加花括号变量。 */
function unbracedVarsBeforeNonAscii(text) {
	const found = [];
	for (const [index, line] of text.split("\n").entries()) {
		for (const match of line.matchAll(/\$[A-Za-z_][A-Za-z0-9_]*/g)) {
			const next = line[(match.index ?? 0) + match[0].length];
			if (next && next.charCodeAt(0) > 0x7f) found.push(`${index + 1}: ${match[0]}`);
		}
	}
	return found;
}

test("macOS 可达的脚本不把中文紧贴在未加花括号的变量后面", () => {
	const text = renderInstallScript(INSTALLER, {
		origin: "https://install.test",
		buildId: "test-build",
		registry: "registry.test",
		postgresImage: "postgres:test",
		meilisearchImage: "meilisearch:test",
		includes: INCLUDES,
	});
	assert.deepEqual(
		unbracedVarsBeforeNonAscii(text),
		[],
		"installer/install-quick.sh（含内联 json.sh）有变量紧贴中文，必须改成花括号写法",
	);
});

test("bash 3.2：sudo 重入的空数组展开带 + 守卫", () => {
	const dollar = "$";
	const safe = dollar + "{ORIG_ARGS[@]+\"" + dollar + "{ORIG_ARGS[@]}\"" + "}";
	const unsafe = 'exec sudo -u "$SUDO_USER" -H bash "$0" "' + dollar + '{ORIG_ARGS[@]}"';
	assert.ok(INSTALLER.includes(safe), "缺少 bash 3.2 安全的空数组展开");
	assert.ok(!INSTALLER.includes(unsafe), "仍有未守卫的空数组展开，macOS bash 3.2 会 unbound");
});
