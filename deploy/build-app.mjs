import { buildApp, prepareBuild } from "./build-products.mjs";
import { parseClientDeploymentArg } from "./deployment-code.mjs";

const deployment = parseClientDeploymentArg(process.argv.slice(2));
const context = prepareBuild({ deployment });
const appPath = buildApp(context, deployment);
console.log(`App build completed: ${context.buildId} (${appPath})`);
