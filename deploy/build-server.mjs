import { buildServer, prepareBuild } from "./build-products.mjs";

const context = prepareBuild();
await buildServer(context);
console.log(`Server build completed: ${context.buildId}`);
