/**
 * 打包侧部署代号解析。
 *
 * 只有一个保留代号 dev：它是「本地跑源码」的身份（数据根在仓库 data/），
 * 不能当部署代号或客户端包代号。acceptance 是普通代号——验收环境用
 * BEECODEAI_DIR 隔离自己的数据根，见 docs/release-build.md。
 */
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
const RESERVED_DEPLOYMENTS = new Set(["dev"]);

function readDeploymentArg(argv) {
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
	return code;
}

/** 解析并校验打包代号；server、APP、桌面、iOS 共用这一条规则。 */
export function parseDeploymentArg(argv) {
	const code = readDeploymentArg(argv);
	if (RESERVED_DEPLOYMENTS.has(code)) {
		throw new Error(
			`部署代号 "${code}" 是本地运行时身份，不能用作部署代号或客户端包代号；` +
				"请改用其他代号，例如 acceptance、t<任务编号>",
		);
	}
	return code;
}
