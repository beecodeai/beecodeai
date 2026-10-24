import assert from "node:assert/strict";
import test from "node:test";
import { parseArgs, upstream } from "./publish-images.mjs";

test("upstream pins exact tags in the public namespace", () => {
	assert.deepEqual(
		upstream.map((image) => image.name + ":" + image.tag),
		[
			"postgres:17.11-bookworm",
			"meilisearch:v1.53.1",
			"gitea:1.27.3",
			"gitea-act-runner:0.6.1",
			"node:24-bookworm-slim",
		],
	);
});

test("parses an explicit build id", () => {
	assert.equal(parseArgs(["--build-id", "20261024014803-db6453857ab5"]), "20261024014803-db6453857ab5");
});

test("rejects unknown args and invalid build ids", () => {
	assert.throws(() => parseArgs(["--nope"]), /unknown argument/);
	assert.throws(() => parseArgs(["--build-id", "latest"]), /invalid build id/);
});
