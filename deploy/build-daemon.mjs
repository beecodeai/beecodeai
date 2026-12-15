import {
	buildDaemon,
	DAEMON_TARGETS,
	prepareBuild,
} from "./build-products.mjs";
import { parseBuildArgs } from "./build-args.mjs";

const usage = `只构建 daemon 制品。

用法：
  bun deploy/build-daemon.mjs [--target <target>]...

参数：
  --target <target>  可重复；缺省构建全部。可选 ${Object.keys(DAEMON_TARGETS).join("、")}
  -h, --help         打印本帮助并退出

说明：
  构建会先清空 build/ 与 dist/release、dist/acceptance。`;

const args = parseBuildArgs({
	argv: process.argv.slice(2),
	command: "bun deploy/build-daemon.mjs",
	usage,
	options: {
		target: { type: "string", multiple: true },
	},
});
const targets = args.target ?? [];
for (let index = 0; index < targets.length; index += 1) {
	const target = targets[index];
	if (!Object.hasOwn(DAEMON_TARGETS, target))
		throw new Error(`Unsupported daemon target: ${target}`);
	if (targets.indexOf(target) !== index)
		throw new Error(`Duplicate daemon target: ${target}`);
}
const context = prepareBuild();
await buildDaemon(context, targets.length > 0 ? targets : undefined);
console.log(`Daemon build completed: ${context.buildId}`);
