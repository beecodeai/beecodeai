import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { after } from "node:test";

const scriptPath = resolve("deploy/enterprise/install.sh");
const root = mkdtempSync(join(tmpdir(), "bcai-install-test-"));
after(() => rmSync(root, { recursive: true, force: true }));

const INSTALL_ARGS = [
	"--server",
	"https://example.invalid",
	"--build",
	"20260917124705-f8436776eae0",
	"--config",
	"beecodeai_test",
];

// curl -o writes the downloaded script without an execute bit.
function downloadedCopy(name) {
	const copy = join(root, name);
	writeFileSync(copy, readFileSync(scriptPath));
	chmodSync(copy, 0o644);
	return copy;
}

const FAKE_ID = '#!/bin/sh\ncase "$1" in\n  -un) echo tester ;;\n  *) exit 0 ;;\nesac\n';
const FAKE_TOOL = '#!/bin/sh\nfor a in "$@"; do echo "$a"; done > "$RECORD"\nexit 0\n';

// A PATH with only our fakes: a fake id plus the given privilege tool. This
// keeps the real sudo/su out of the picture.
function fakePath(tool) {
	const bin = join(root, "bin-" + tool);
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "id"), FAKE_ID, { mode: 0o755 });
	writeFileSync(join(bin, tool), FAKE_TOOL, { mode: 0o755 });
	return bin;
}

function run(copy, bin, record) {
	return spawnSync("/bin/bash", [copy, ...INSTALL_ARGS], {
		encoding: "utf8",
		env: { ...process.env, PATH: bin, RECORD: record },
	});
}

test("curl-downloaded 0644 install.sh self-escalates via sudo with bash", () => {
	const copy = downloadedCopy("sudo-install.sh");
	const record = join(root, "sudo-args");
	const bin = fakePath("sudo");
	const result = run(copy, bin, record);
	assert.equal(result.status, 0, result.stderr);
	const args = readFileSync(record, "utf8").trim().split("\n");
	assert.equal(args[0], "--");
	assert.equal(args[1], "bash");
	assert.equal(args[2], copy);
	assert.ok(args.includes("--user"), "install user is forwarded on re-entry");
});

test("curl-downloaded 0644 install.sh self-escalates via su -c with bash", () => {
	const copy = downloadedCopy("su-install.sh");
	const record = join(root, "su-args");
	const bin = fakePath("su");
	const result = run(copy, bin, record);
	assert.equal(result.status, 0, result.stderr);
	const args = readFileSync(record, "utf8").trim().split("\n");
	assert.equal(args[0], "-c");
	assert.match(args[1], /^bash /);
	assert.ok(args[1].includes(copy), "su command runs the script through bash");
	assert.equal(args[2], "root");
});

test("fails clearly when neither sudo nor su exists", () => {
	const copy = downloadedCopy("none-install.sh");
	const bin = join(root, "bin-none");
	mkdirSync(bin, { recursive: true });
	writeFileSync(join(bin, "id"), FAKE_ID, { mode: 0o755 });
	const result = run(copy, bin, join(root, "unused"));
	assert.notEqual(result.status, 0);
	assert.match(result.stderr, /既没有 sudo 也没有 su/);
});
test("verifies the extracted daemon and requires the Linux/macOS host", () => {
	const source = readFileSync(scriptPath, "utf8");
	assert.match(source, /\[\[ -f "\$TMP\/extract\/beecodeai" \]\]/);
	assert.match(source, /beecodeai-desktop/);
	assert.match(source, /解压后缺少 beecodeai/);
	assert.match(source, /包缺少 host: beecodeai-desktop/);
});
