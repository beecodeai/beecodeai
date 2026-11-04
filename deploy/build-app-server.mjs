import { resolve } from "node:path";
import { buildApp, prepareBuild } from "./build-products.mjs";
import { parseClientDeploymentArg } from "./deployment-code.mjs";

/**
 * 手机服务端版 APK 的独立构建入口。
 *
 * 为什么不进 build-all：服务端版要额外的本地运行时资产（Termux 包、Pi 归档、
 * Meilisearch 产物，约 120MB，放在阿里云盘，见 deploy/android-runtime/README.md）。
 * 一键全量构建不应该因为少一份素材就整体失败。
 *
 * 用法：
 *   node deploy/build-app-server.mjs --deployment prod
 *   node deploy/build-app-server.mjs --deployment prod --assets-dir ~/android-runtime
 */
const argv = process.argv.slice(2);
const assetsIndex = argv.indexOf("--assets-dir");
const assetsArg = assetsIndex >= 0 ? argv[assetsIndex + 1] : undefined;
if (assetsArg && assetsArg.startsWith("--")) throw new Error("--assets-dir 需要一个目录");
const assetsDir = assetsArg ? resolve(assetsArg) : undefined;

const deployment = parseClientDeploymentArg(argv);
const context = prepareBuild({ deployment });
const appPath = buildApp(context, deployment, { edition: "server", assetsDir });
console.log(`手机服务端版构建完成: ${context.buildId} (${appPath})`);
