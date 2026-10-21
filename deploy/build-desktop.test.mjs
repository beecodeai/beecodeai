import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const source = readFileSync(new URL("./build-desktop.mjs", import.meta.url), "utf8");

test("build-desktop is a self-contained deployment-scoped entrypoint", () => {
	assert.match(source, /parseDeploymentArg\(argv\)/);
	assert.match(source, /prepareBuild\(\{ requireClean: !argv\.includes\("--allow-dirty"\) \}\)/);
	assert.match(source, /buildDesktop\(context, deployment\)/);
	assert.doesNotMatch(source, /buildDaemon\(context\)/);
});
