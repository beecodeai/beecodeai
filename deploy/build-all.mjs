import {
	buildApp,
	buildDaemon,
	buildRuntimeTestBundle,
	buildServer,
	prepareBuild,
} from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
const context = prepareBuild();
await buildServer(context, deployment);
await buildDaemon(context);
buildRuntimeTestBundle(context);
buildApp(context, deployment);
console.log(`Build completed: ${context.buildId}`);
