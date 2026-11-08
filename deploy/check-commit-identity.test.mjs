import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { main, parseDenylist, violations } from './check-commit-identity.mjs';

const rec = (name, mail, kind = 'author') => ({ sha: 'x', kind, name, mail });

test('AI 名称与 Agent 邮箱域被拦', () => {
  const bad = violations([
    rec('Claude Code', 'dev@example.org'),
    rec('GitHub Copilot', 'dev@example.org'),
    rec('guyskk', 'guyskk@example.org', 'committer'),
    rec('codex', 'dev@example.org'),
    rec('someone', 'bot@localhost'),
  ]);
  assert.deepEqual(
    bad.map((r) => r.name),
    ['Claude Code', 'GitHub Copilot', 'codex', 'someone'],
  );
});

test('人类提交人放行', () => {
  const ok = [rec('guyskk', 'guyskk@example.org'), rec('guyskk', 'guyskk@users.noreply.github.com', 'committer')];
  assert.deepEqual(violations(ok), []);
});

test('仓库外清单：整串命中被拦', () => {
  const bad = violations([rec('fakealias1', 'dev@example.org')], ['fakealias1']);
  assert.deepEqual(
    bad.map((r) => r.name),
    ['fakealias1'],
  );
});

test('仓库外清单：切词命中被拦', () => {
  const bad = violations([rec('Fakealias1 Foo', 'dev@example.org')], ['fakealias1']);
  assert.deepEqual(
    bad.map((r) => r.name),
    ['Fakealias1 Foo'],
  );
});

test('仓库外清单不影响无关身份', () => {
  assert.deepEqual(violations([rec('Someone Else', 'dev@example.org')], ['fakealias1']), []);
});

test('清单解析忽略空行与注释', () => {
  assert.deepEqual(parseDenylist('\nfakealias1\n# 注释\n\nfakealias2\n'), ['fakealias1', 'fakealias2']);
});

test('显式清单读不到时退出码 2', () => {
  const missing = join(mkdtempSync(join(tmpdir(), 'idcheck-')), 'nope.txt');
  assert.equal(main([`--denylist=${missing}`]), 2);
});

test('显式清单为空时退出码 2', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idcheck-'));
  const empty = join(dir, 'empty.txt');
  writeFileSync(empty, '# 只有注释\n\n');
  assert.equal(main([`--denylist=${empty}`]), 2);
});

function pendingRepo(name, mail) {
  const dir = mkdtempSync(join(tmpdir(), 'idcheck-pending-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', name], { cwd: dir });
  execFileSync('git', ['config', 'user.email', mail], { cwd: dir });
  return dir;
}

function runPending(dir, args = []) {
  const script = fileURLToPath(new URL('./check-commit-identity.mjs', import.meta.url));
  return spawnSync(process.execPath, [script, '--pending', ...args], { cwd: dir, encoding: 'utf8' });
}

test('--pending：清单里的名字在提交前被拦', () => {
  const dir = pendingRepo('fakealias1', 'dev@example.org');
  const list = join(dir, 'identity-denylist.txt');
  writeFileSync(list, 'fakealias1\n');
  const run = runPending(dir, [`--denylist=${list}`]);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /AI\/Agent identit/);
});

test('--pending：仓库既有身份通过', () => {
  const run = runPending(pendingRepo('guyskk', 'guyskk@example.org'));
  assert.equal(run.status, 0);
  assert.match(run.stdout, /PASS: commit identities clean/);
});

function runPendingWithEnv(dir, env) {
  const script = fileURLToPath(new URL('./check-commit-identity.mjs', import.meta.url));
  return spawnSync(process.execPath, [script, '--pending'], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
}

test('环境变量清单：文件存在时生效', () => {
  const dir = pendingRepo('fakealias1', 'dev@example.org');
  const list = join(dir, 'identity-denylist.txt');
  writeFileSync(list, 'fakealias1\n');
  const run = runPendingWithEnv(dir, { IDENTITY_DENYLIST_FILE: list });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /AI\/Agent identit/);
});

test('环境变量清单：文件不存在时跳过', () => {
  const dir = pendingRepo('fakealias1', 'dev@example.org');
  const run = runPendingWithEnv(dir, { IDENTITY_DENYLIST_FILE: join(dir, 'missing.txt') });
  assert.equal(run.status, 0);
});
