import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(repoRoot, "dist");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const pattern = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-[0-9a-f]{12}$/;

function isBuildId(value) {
	const match = pattern.exec(value);
	if (!match) return false;
	const [, yearText, monthText, dayText, hourText, minuteText, secondText] =
		match;
	const year = Number(yearText);
	const month = Number(monthText);
	const day = Number(dayText);
	const hour = Number(hourText);
	const minute = Number(minuteText);
	const second = Number(secondText);
	if (
		month < 1 ||
		month > 12 ||
		day < 1 ||
		hour > 23 ||
		minute > 59 ||
		second > 59
	)
		return false;
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	date.setUTCHours(hour, minute, second, 0);
	return (
		date.getUTCFullYear() === year &&
		date.getUTCMonth() === month - 1 &&
		date.getUTCDate() === day &&
		date.getUTCHours() === hour &&
		date.getUTCMinutes() === minute &&
		date.getUTCSeconds() === second
	);
}

function generatedBuildId() {
	const now = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
	const commit = execFileSync("git", ["rev-parse", "HEAD"], {
		cwd: repoRoot,
		encoding: "utf8",
	}).trim();
	if (!/^[0-9a-f]{40}$/.test(commit))
		throw new Error(`Invalid Git commit ID: ${commit}`);
	return `${now}-${commit.slice(0, 12)}`;
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });
const buildId = Object.hasOwn(process.env, "BEECODEAI_BUILD_ID")
	? process.env.BEECODEAI_BUILD_ID
	: generatedBuildId();
if (!isBuildId(buildId))
	throw new Error(`Invalid BEECODEAI_BUILD_ID: ${buildId}`);
for (const moduleName of ["server", "daemon", "webapp"]) {
	const output = join(distDir, moduleName);
	const result = spawnSync(
		npm,
		[
			"--prefix",
			moduleName,
			"run",
			"build:production",
			"--",
			"--output",
			output,
		],
		{
			cwd: repoRoot,
			env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
			stdio: "inherit",
		},
	);
	if (result.status !== 0) process.exit(result.status ?? 1);
	if (readdirSync(output).length === 0)
		throw new Error(`${moduleName} output is empty`);
}

const androidOutput = join(distDir, "app");
const androidResult = spawnSync(
	npm,
	[
		"--prefix",
		"webapp",
		"run",
		"build:android",
		"--",
		"--output",
		androidOutput,
	],
	{
		cwd: repoRoot,
		env: { ...process.env, BEECODEAI_BUILD_ID: buildId },
		stdio: "inherit",
	},
);
if (androidResult.status !== 0) process.exit(androidResult.status ?? 1);
if (readdirSync(androidOutput).length !== 2)
	throw new Error("Android output must contain prodDebug and devDebug APKs");

writeFileSync(
	join(distDir, "build-info.json"),
	`${JSON.stringify({ buildId }, null, 2)}\n`,
);
console.log(`Build completed: ${buildId}`);
