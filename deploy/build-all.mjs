import {
	buildApp,
	buildDaemon,
	buildRuntimeTestBundle,
	buildServer,
	prepareBuild,
} from "./build-products.mjs";

if (process.argv.length !== 2)
	throw new Error("deploy/build-all.mjs does not accept arguments");
const context = prepareBuild();
await buildServer(context);
await buildDaemon(context);
buildRuntimeTestBundle(context);
buildApp(context);
console.log(`Build completed: ${context.buildId}`);
