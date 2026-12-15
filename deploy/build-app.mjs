import { buildApp, prepareBuild } from "./build-products.mjs";
import { parseBuildArgs } from "./build-args.mjs";
import { parseDeploymentCode } from "./deployment-code.mjs";

const usage = `只构建标准版 APK。

用法：
  node deploy/build-app.mjs --deployment <代号> [参数]

参数：
  --deployment <代号>  部署代号，不能省略
  --allow-dirty        工作区不干净也继续构建（本地 POC）
  -h, --help           打印本帮助并退出

说明：
  prod 代号构建对外分发的包，需要固定密钥签名配置（见 docs/release-build.md）；
  其它代号用 debug 变体，不需要签名。
  构建会先清空 build/ 与 dist/release、dist/acceptance。`;

const args = parseBuildArgs({
	argv: process.argv.slice(2),
	command: "node deploy/build-app.mjs",
	usage,
	options: {
		deployment: { type: "string" },
		"allow-dirty": { type: "boolean" },
	},
});
const deployment = parseDeploymentCode(args.deployment);
// 发布制品必须从干净提交构建，与 build-all / build-desktop 同一套约定；本地 POC 显式加 --allow-dirty。
const context = prepareBuild({ deployment, requireClean: args["allow-dirty"] !== true });
const appPath = buildApp(context, deployment);
console.log(`App build completed: ${context.buildId} (${appPath})`);
