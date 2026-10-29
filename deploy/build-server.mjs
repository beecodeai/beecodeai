import { buildBaseServerImage, prepareBuild } from "./build-products.mjs";

const context = prepareBuild();
await buildBaseServerImage(context);
console.log(`Server base image build completed: ${context.buildId}`);
