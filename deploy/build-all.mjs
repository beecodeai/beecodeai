import {
	buildApp,
	buildDaemonRaw,
	buildLinuxHosts,
	buildMacHosts,
	buildRuntimeTestBundle,
	buildServer,
	buildWindowsDesktop,
	DAEMON_TARGETS,
	packageBuiltDaemon,
	prepareBuild,
} from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
// 开源全量构建默认使用中性部署代号 oss；build-app / build-desktop 仍要求显式 --deployment。
if (!argv.includes("--deployment")) argv.push("--deployment", "oss");
const deployment = parseDeploymentArg(argv);
// --skip-windows-desktop：跳过 Windows 桌面安装器（Velopack Setup）。windows-x64 裸
// daemon 仍照常构建，已装 Windows 机器可继续 hostSync 升级；企业离线包默认行为不变。
const skipWindowsDesktop = argv.includes("--skip-windows-desktop");
// 发布/验收构建要求工作区干净；本地 POC 可加 --allow-dirty。
const context = prepareBuild({ requireClean: !argv.includes("--allow-dirty") });
await buildServer(context);
const targets = Object.keys(DAEMON_TARGETS);
const desktopByTarget = {
	...buildLinuxHosts(context, targets),
	...buildMacHosts(context, targets),
};
const rawDir = buildDaemonRaw(context, targets);
const windowsDesktop = skipWindowsDesktop
	? undefined
	: buildWindowsDesktop(context, deployment, rawDir);
await packageBuiltDaemon(context, {
	targets,
	rawDir,
	windowsDesktop,
	desktopByTarget,
	skipWindowsSetup: skipWindowsDesktop,
});
buildRuntimeTestBundle(context);
buildApp(context, deployment);
console.log(
	`Build completed: ${context.buildId}${skipWindowsDesktop ? " (windows desktop skipped)" : ""}`,
);
