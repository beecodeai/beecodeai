import {
	buildDaemon,
	DAEMON_TARGETS,
	prepareBuild,
} from "./build-products.mjs";

const args = process.argv.slice(2);
const targets = [];
for (let index = 0; index < args.length; index += 2) {
	if (args[index] !== "--target" || !args[index + 1]) {
		throw new Error(
			"Usage: node deploy/build-daemon.mjs [--target <target>]...",
		);
	}
	const target = args[index + 1];
	if (!Object.hasOwn(DAEMON_TARGETS, target))
		throw new Error(`Unsupported daemon target: ${target}`);
	if (targets.includes(target))
		throw new Error(`Duplicate daemon target: ${target}`);
	targets.push(target);
}
const context = prepareBuild();
await buildDaemon(context, targets.length > 0 ? targets : undefined);
console.log(`Daemon build completed: ${context.buildId}`);
