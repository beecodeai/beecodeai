import { buildDesktop, prepareBuild } from "./build-products.mjs";
import { parseClientDeploymentArg } from "./deployment-code.mjs";

const argv = process.argv.slice(2);
const deployment = parseClientDeploymentArg(argv);
const context = prepareBuild({
	deployment,
	requireClean: !argv.includes("--allow-dirty"),
});
await buildDesktop(context, deployment);
console.log(`Desktop build completed: ${context.buildId} (${deployment})`);
