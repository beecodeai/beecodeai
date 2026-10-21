import { buildDesktop, prepareBuild } from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
const deployment = parseDeploymentArg(argv);
// 发布/验收构建要求工作区干净；本地 POC 可加 --allow-dirty。
const context = prepareBuild({ requireClean: !argv.includes("--allow-dirty") });
await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId}`);
