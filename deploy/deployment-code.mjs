/**
 * 打包侧部署代号解析。
 *
 * parseDeploymentArg：服务端发布构建，拒绝 dev（dev 是客户端 flavor）。
 * parseClientDeploymentArg：客户端构建，允许 dev，用于同机安装正式/开发版。
 */
const DEPLOYMENT_CODE_PATTERN = /^[a-z0-9][a-z0-9-]{0,30}$/;
const RESERVED_PACKAGING_DEPLOYMENTS = new Set(["dev"]);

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

export function parseDeploymentArg(argv) {
	const code = readDeploymentArg(argv);
	if (RESERVED_PACKAGING_DEPLOYMENTS.has(code)) {
		throw new Error(`部署代号 "${code}" 为保留字（dev 是 Android debug flavor）`);
	}
	return code;
}

export function parseClientDeploymentArg(argv) {
	return readDeploymentArg(argv);
}
