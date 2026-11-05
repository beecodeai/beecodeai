import {
	buildDesktop,
	buildMacosDesktop,
	parseDesktopPlatform,
	prepareBuild,
} from "./build-products.mjs";
import {
	assertInstallableDeployment,
	parseClientDeploymentArg,
} from "./deployment-code.mjs";

const argv = process.argv.slice(2);
// 桌面安装包会装系统服务：保留代号（dev/acceptance）出的包装不了守护进程，构建期就拦住。
const deployment = assertInstallableDeployment(parseClientDeploymentArg(argv));
const platformIndex = argv.indexOf("--platform");
const platformValue = platformIndex >= 0 ? argv[platformIndex + 1] : undefined;
if (platformIndex >= 0 && (!platformValue || platformValue.startsWith("--")))
	throw new Error("--platform 需要一个值：windows-x64 或 macos-arm64");
const platform = parseDesktopPlatform(platformValue);
const context = prepareBuild({
	deployment,
	requireClean: !argv.includes("--allow-dirty"),
});
if (platform === "macos-arm64") await buildMacosDesktop(context, deployment);
else await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId} (${deployment}, ${platform})`);
