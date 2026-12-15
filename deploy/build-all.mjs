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
import { parseBuildArgs } from "./build-args.mjs";
import { parseDeploymentCode } from "./deployment-code.mjs";

const usage = `构建全部发布制品：daemon、桌面端、标准版 APK、Server 镜像和离线包素材。

用法：
  node deploy/build-all.mjs [参数]

参数：
  --deployment <代号>     部署代号，缺省 prod
  --server-arch <架构>    Server 镜像架构，缺省 all（amd64,arm64）
  --with-app-server       同时产出手机服务端版 APK，必须同时给 --assets-dir
  --assets-dir <目录>     手机服务端版的运行时资产目录
  --skip-windows-desktop  跳过 Windows 桌面安装包（演示构建用，不能用于正式离线包）
  --allow-dirty           工作区不干净也继续构建（本地 POC）
  -h, --help              打印本帮助并退出

说明：
  缺省 prod 会构建对外分发的 APK，必须提供固定密钥签名配置（见 docs/release-build.md）；
  qa、acceptance 等其它代号用 debug 变体，不需要签名。
  构建会先清空 build/ 与 dist/release、dist/acceptance。`;

const args = parseBuildArgs({
	argv: process.argv.slice(2),
	command: "node deploy/build-all.mjs",
	usage,
	options: {
		// 默认 prod；dev 是本地运行时身份，不能作为发布代号（规则见 deployment-code.mjs）。
		deployment: { type: "string", default: "prod" },
		"server-arch": { type: "string" },
		"with-app-server": { type: "boolean" },
		"assets-dir": { type: "string" },
		"skip-windows-desktop": { type: "boolean" },
		"allow-dirty": { type: "boolean" },
	},
});
const deployment = parseDeploymentCode(args.deployment);
const skipWindowsDesktop = args["skip-windows-desktop"] === true;

/**
 * --with-app-server：同一次构建里也产出手机服务端版（主机版）APK。
 * 它必须与制品同 buildId，否则主机版拿不到自己的安装包；缺 --assets-dir 直接失败，不静默跳过。
 */
const withAppServer = args["with-app-server"] === true;
const assetsArg = args["assets-dir"];
const assetsDir = assetsArg ? resolve(assetsArg) : undefined;
if (withAppServer && !assetsDir) {
	throw new Error("--with-app-server 需要同时传 --assets-dir <运行时资产目录>");
}

/** --server-arch 缺省 all（双架构，与改动前一致）；部署到单一架构时显式传 amd64。 */
const serverArches = parseServerArch(args["server-arch"]);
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
	requireClean: args["allow-dirty"] !== true,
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
