import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import test from "node:test";

test("installer json_get self-test", () => {
	const script = fileURLToPath(new URL("./installer/json.test.sh", import.meta.url));
	const output = execFileSync("bash", [script], { encoding: "utf8" });
	assert.match(output, /ALL TESTS PASSED/);
});
