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
import { buildInstallScript } from "./build-install-script.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
// 默认 prod；dev 是客户端 flavor，不允许作为服务端发布构建。
if (!argv.includes("--deployment")) argv.push("--deployment", "prod");
const deployment = parseDeploymentArg(argv);
const skipWindowsDesktop = argv.includes("--skip-windows-desktop");
const context = prepareBuild({
	deployment,
	requireClean: !argv.includes("--allow-dirty"),
});

const targets = Object.keys(DAEMON_TARGETS);
const rawDir = buildDaemonRaw(context, targets);
const desktopByTarget = {
	...buildLinuxHosts(context, targets),
	...buildMacHosts(context, targets),
};
const windowsDesktop = skipWindowsDesktop
	? undefined
	: buildWindowsDesktop(context, deployment, rawDir);
const appPath = buildApp(context, deployment);
await packageBuiltDaemon(context, {
	targets,
	rawDir,
	windowsDesktop,
	desktopByTarget,
	appPath,
});
await buildServer(context);
buildInstallScript(context);
buildRuntimeTestBundle(context);
console.log(
	`Build completed: ${context.buildId} (${deployment})${skipWindowsDesktop ? " (windows desktop skipped)" : ""}`,
);
