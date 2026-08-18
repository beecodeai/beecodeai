import { buildApp, prepareBuild } from "./build-products.mjs";

if (process.argv.length !== 2)
	throw new Error("deploy/build-app.mjs does not accept arguments");
const context = prepareBuild();
buildApp(context);
console.log(`App build completed: ${context.buildId}`);
