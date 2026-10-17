import { buildDesktop, prepareBuild } from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
const context = prepareBuild();
await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId}`);
