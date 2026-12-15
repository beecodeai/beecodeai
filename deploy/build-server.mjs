import { buildBaseServerImage, prepareBuild } from "./build-products.mjs";
import { parseBuildArgs } from "./build-args.mjs";

const usage = `只构建不含 /dl 的基础 Server 镜像（本地使用）。

用法：
  node deploy/build-server.mjs

参数：
  -h, --help  打印本帮助并退出

说明：
  构建会先清空 build/、dist/release 与 dist/acceptance，再产出 webapp/dist、server-dist 并装配镜像。`;

// 这个入口没有参数：多余参数直接报错，避免误以为能按某个代号构建。
parseBuildArgs({
	argv: process.argv.slice(2),
	command: "node deploy/build-server.mjs",
	usage,
});

const context = prepareBuild();
await buildBaseServerImage(context);
console.log(`Server base image build completed: ${context.buildId}`);
