import {
	buildDesktop,
	buildMacosDesktop,
	parseDesktopPlatform,
	prepareBuild,
} from "./build-products.mjs";
import { buildInstallScript } from "./build-install-script.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
const deployment = parseDeploymentArg(argv);
const platformIndex = argv.indexOf("--platform");
const platformValue = platformIndex >= 0 ? argv[platformIndex + 1] : undefined;
if (platformIndex >= 0 && (!platformValue || platformValue.startsWith("--")))
	throw new Error("--platform 需要一个值：windows-x64 或 macos-arm64");
const platform = parseDesktopPlatform(platformValue);
const context = prepareBuild({
	deployment,
	requireClean: !argv.includes("--allow-dirty"),
});
// 非 prod 桌面需要把本次安装脚本作为 sidecar 打进包；prod 仍从正式站点取，不生成。
if (deployment !== "prod") buildInstallScript(context);
if (platform === "macos-arm64") await buildMacosDesktop(context, deployment);
else await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId} (${deployment}, ${platform})`);
