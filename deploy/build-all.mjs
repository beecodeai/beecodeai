import {
	buildApp,
	buildDaemonRaw,
	buildRuntimeTestBundle,
	buildServer,
	buildWindowsDesktop,
	DAEMON_TARGETS,
	packageBuiltDaemon,
	prepareBuild,
} from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
// --skip-windows-desktop：跳过 Windows 桌面安装器（NSIS Setup）。windows-x64 裸
// daemon 仍照常构建，已装 Windows 机器可继续 hostSync 升级；企业离线包默认行为不变。
const skipWindowsDesktop = process.argv.includes("--skip-windows-desktop");
const context = prepareBuild();
await buildServer(context);
const targets = Object.keys(DAEMON_TARGETS);
const rawDir = buildDaemonRaw(context, targets);
const windowsDesktop = skipWindowsDesktop
	? undefined
	: buildWindowsDesktop(context, deployment, rawDir);
packageBuiltDaemon(context, {
	targets,
	rawDir,
	windowsDesktop,
	skipWindowsSetup: skipWindowsDesktop,
});
buildRuntimeTestBundle(context);
buildApp(context, deployment);
console.log(
	`Build completed: ${context.buildId}${skipWindowsDesktop ? " (windows desktop skipped)" : ""}`,
);
