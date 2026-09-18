import { buildApp, prepareBuild } from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
const context = prepareBuild();
buildApp(context, deployment);
console.log(`App build completed: ${context.buildId}`);
