import {
	buildApp,
	buildDaemonRaw,
	buildRuntimeTestBundle,
	buildServer,
	buildWindowsDesktop,
	DAEMON_TARGETS,
	packageBuiltDaemon,
	prepareBuild,
} from "./build-products.mjs";
import { parseDeploymentArg } from "./deployment-code.mjs";

const deployment = parseDeploymentArg(process.argv.slice(2));
const context = prepareBuild();
await buildServer(context);
const targets = Object.keys(DAEMON_TARGETS);
const rawDir = buildDaemonRaw(context, targets);
const windowsDesktop = buildWindowsDesktop(context, deployment, rawDir);
packageBuiltDaemon(context, { targets, rawDir, windowsDesktop });
buildRuntimeTestBundle(context);
buildApp(context, deployment);
console.log(`Build completed: ${context.buildId}`);
