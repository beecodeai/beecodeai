import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { main, parseDenylist, violations } from './check-commit-identity.mjs';

const rec = (name, mail, kind = 'author') => ({ sha: 'x', kind, name, mail });

test('AI 名称与 Agent 邮箱域被拦', () => {
  const bad = violations([
    rec('DSH', 'dsh@local'),
    rec('CEO百万', 'ceo@beecode.ai'),
    rec('guyskk', 'guyskk@example.org', 'committer'),
    rec('codex', 'dev@example.org'),
  ]);
  assert.deepEqual(
    bad.map((r) => r.name),
    ['DSH', 'CEO百万', 'codex'],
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
