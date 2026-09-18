import { buildServer, prepareBuild } from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
const context = prepareBuild();
await buildServer(context, deployment);
console.log(`Server build completed: ${context.buildId}`);
