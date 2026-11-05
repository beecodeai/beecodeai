/**
 * 打包侧部署代号解析。
 *
 * parseDeploymentArg：服务端发布构建，拒绝 dev（dev 是客户端 flavor）。
 * parseClientDeploymentArg：客户端构建允许 dev，用于界面预览。
 * assertInstallableDeployment：桌面安装包额外要求「可安装」代号——daemon CLI 把
 * dev/acceptance 当运行时保留字（数据根走仓库 data/ 而不是 ~/.beecodeai-<代号>），
 * 用它们出的包能启动却装不了守护进程，所以在这里提前拦住。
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

/** 运行时保留代号：本地开发运行时与验收环境，不能安装成系统服务。 */
const RESERVED_INSTALL_DEPLOYMENTS = new Set(["dev", "acceptance"]);

/** 桌面安装包必须用可安装的部署代号；保留代号会产出「能启动、装不了守护进程」的包。 */
export function assertInstallableDeployment(code, surface = "桌面安装包") {
	if (!RESERVED_INSTALL_DEPLOYMENTS.has(code)) return code;
	throw new Error(
		`部署代号 "${code}" 是保留字（本地开发运行时/验收环境），${surface}装不了守护进程；` +
			"请改用其他代号，例如 t<任务编号>",
	);
}
