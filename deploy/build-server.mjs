import { buildServer, prepareBuild } from "./build-products.mjs";

if (process.argv.length !== 2)
	throw new Error("deploy/build-server.mjs does not accept arguments");
const context = prepareBuild();
await buildServer(context);
console.log(`Server build completed: ${context.buildId}`);
