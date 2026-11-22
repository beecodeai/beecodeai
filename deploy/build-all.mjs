import {
	appendAppServerArtifact,
	buildApp,
	buildDaemonRaw,
	buildLinuxHosts,
	buildMacHosts,
	buildRuntimeTestBundle,
	buildServer,
	buildWebappDist,
	buildWindowsDesktop,
	DAEMON_TARGETS,
	packageBuiltDaemon,
	parseServerArch,
	preflightAndroidSigning,
	prepareBuild,
} from "./build-products.mjs";
import { resolve } from "node:path";
import { buildInstallScript } from "./build-install-script.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
// 默认 prod；dev 是本地运行时身份，不能作为发布代号（规则见 deployment-code.mjs）。
if (!argv.includes("--deployment")) argv.push("--deployment", "prod");
const deployment = parseDeploymentArg(argv);
const skipWindowsDesktop = argv.includes("--skip-windows-desktop");

/**
 * --with-app-server：同一次构建里也产出手机服务端版（主机版）APK。
 * 它必须与制品同 buildId，否则主机版拿不到自己的安装包；缺 --assets-dir 直接失败，不静默跳过。
 */
const withAppServer = argv.includes("--with-app-server");
const assetsIndex = argv.indexOf("--assets-dir");
const assetsArg = assetsIndex >= 0 ? argv[assetsIndex + 1] : undefined;
if (assetsArg && assetsArg.startsWith("--")) throw new Error("--assets-dir 需要一个目录");
if (withAppServer && !assetsArg) {
	throw new Error("--with-app-server 需要同时传 --assets-dir <运行时资产目录>");
}
const assetsDir = assetsArg ? resolve(assetsArg) : undefined;

/** --server-arch 缺省 all（双架构，与改动前一致）；部署到单一架构时显式传 amd64。 */
const serverArchIndex = argv.indexOf("--server-arch");
const serverArchValue =
	serverArchIndex >= 0 ? argv[serverArchIndex + 1] : undefined;
if (serverArchIndex >= 0 && (!serverArchValue || serverArchValue.startsWith("--"))) {
	throw new Error("--server-arch 需要一个值：all、amd64、arm64 或逗号组合（如 amd64,arm64）");
}
const serverArches = parseServerArch(serverArchValue);
const hostServerArch = { x64: "amd64", arm64: "arm64" }[process.arch];
const extraArches = serverArches.filter((arch) => arch !== hostServerArch);
console.log(
	`Server 镜像架构: ${serverArches.join(",")}${
		extraArches.length > 0
			? `（${extraArches.join(",")} 是非宿主架构，多一份装配与镜像导出）`
			: ""
	}`,
);

// 缺安卓签名配置时在清 build/、开始编译之前就失败；与真实 APK 构建共用同一个检查入口。
preflightAndroidSigning(deployment);

const context = prepareBuild({
	deployment,
	requireClean: !argv.includes("--allow-dirty"),
});
// 非 prod 桌面要把本次脚本作为 sidecar 打进安装包；prod 也在这里生成，后面 release 包直接用。
buildInstallScript(context);

const targets = Object.keys(DAEMON_TARGETS);
const rawDir = buildDaemonRaw(context, targets);
const desktopByTarget = {
	...buildLinuxHosts(context, targets),
	...buildMacHosts(context, targets),
};
// web 前端只构建一次：Windows 桌面、APK 与 Server 镜像三处消费同一份 webapp/dist。
const webappDist = buildWebappDist(context, deployment);
const windowsDesktop = skipWindowsDesktop
	? undefined
	: buildWindowsDesktop(context, deployment, rawDir, { webappDist });
const appPath = buildApp(context, deployment, { webappDist });
await packageBuiltDaemon(context, {
	targets,
	rawDir,
	windowsDesktop,
	desktopByTarget,
	appPath,
});
// 主机版 APK 必须排在 packageBuiltDaemon 之后：它要把刚生成的 metadata.json 打进包里，
// 打完再补一条 app-server 条目（14 条），供 CDN 发布使用。
if (withAppServer) {
	const serverApk = buildApp(context, deployment, { edition: "server", assetsDir, webappDist });
	appendAppServerArtifact(context, serverApk);
}
await buildServer(context, serverArches, { webappDist });
buildRuntimeTestBundle(context);
console.log(
	`Build completed: ${context.buildId} (${deployment})${skipWindowsDesktop ? " (windows desktop skipped)" : ""}`,
);