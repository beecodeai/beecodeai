import {
	buildDesktop,
	buildMacosDesktop,
	parseDesktopPlatform,
	prepareBuild,
} from "./build-products.mjs";
import { buildInstallScript } from "./build-install-script.mjs";
import { parseBuildArgs } from "./build-args.mjs";
import { parseDeploymentCode } from "./deployment-code.mjs";

const usage = `只构建桌面端安装包。

用法：
  node deploy/build-desktop.mjs --deployment <代号> [参数]

参数：
  --deployment <代号>  部署代号，不能省略
  --platform <平台>    windows-x64（缺省）或 macos-arm64（仅 macOS arm64 宿主）
  --allow-dirty        工作区不干净也继续构建（本地 POC）
  -h, --help           打印本帮助并退出

说明：
  构建会先清空 build/ 与 dist/release、dist/acceptance。`;

const args = parseBuildArgs({
	argv: process.argv.slice(2),
	command: "node deploy/build-desktop.mjs",
	usage,
	options: {
		deployment: { type: "string" },
		platform: { type: "string" },
		"allow-dirty": { type: "boolean" },
	},
});
const deployment = parseDeploymentCode(args.deployment);
const platform = parseDesktopPlatform(args.platform);
const context = prepareBuild({
	deployment,
	requireClean: args["allow-dirty"] !== true,
});
// 非 prod 桌面需要把本次安装脚本作为 sidecar 打进包；prod 仍从正式站点取，不生成。
if (deployment !== "prod") buildInstallScript(context);
if (platform === "macos-arm64") await buildMacosDesktop(context, deployment);
else await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId} (${deployment}, ${platform})`);
