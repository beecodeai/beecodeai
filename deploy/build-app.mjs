import { buildApp, prepareBuild } from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
const deployment = parseDeploymentArg(argv);
// 发布制品必须从干净提交构建，与 build-all / build-desktop 同一套约定；本地 POC 显式加 --allow-dirty。
const context = prepareBuild({ deployment, requireClean: !argv.includes("--allow-dirty") });
const appPath = buildApp(context, deployment);
console.log(`App build completed: ${context.buildId} (${appPath})`);
