import assert from 'node:assert/strict';
import { test } from 'node:test';
import { violations } from './check-commit-identity.mjs';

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
  const ok = [rec('redacted-name', 'redacted-name@example.org'), rec('redacted-name', 'users.noreply.github.com')];
  assert.deepEqual(violations(ok), []);
});
