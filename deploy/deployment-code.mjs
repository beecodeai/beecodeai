/**
 * 打包侧部署代号解析：`--deployment <代号>` 必填。
 *
 * 与 daemon 的 validateDeploymentCode 同一格式；打包侧额外拒绝 `dev`：
 * prod flavor 的包名 `com.beecodeai.app.<代号>` 会与 dev flavor 的
 * `com.beecodeai.app.dev` 撞包。`acceptance` 是合法打包代号（验收环境用）。
 */
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
const RESERVED_PACKAGING_DEPLOYMENTS = new Set(["dev"]);

export function parseDeploymentArg(argv) {
	const index = argv.indexOf("--deployment");
	const value = index >= 0 ? argv[index + 1] : undefined;
	if (!value || value.startsWith("--")) {
		throw new Error(
			"缺少 --deployment <代号>；示例：node deploy/build-app.mjs --deployment v7",
		);
	}
	const code = value.trim().toLowerCase();
	if (!DEPLOYMENT_CODE_PATTERN.test(code)) {
		throw new Error(`非法部署代号 "${value}"（期望 ${DEPLOYMENT_CODE_PATTERN}）`);
	}
	if (RESERVED_PACKAGING_DEPLOYMENTS.has(code)) {
		throw new Error(`部署代号 "${code}" 为保留字（dev 是 Android debug flavor）`);
	}
	return code;
}
