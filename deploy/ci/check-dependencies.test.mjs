import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseBunAudit, parseNpmAudit } from './check-dependencies.mjs';

const versionOf = () => '1.2.3';

test('npm audit：展开 via 里的公告并只保留 critical/high', () => {
  const report = {
    vulnerabilities: {
      'pkg-a': {
        severity: 'critical',
        via: [{ url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', severity: 'critical', title: 'A' }],
      },
      'pkg-b': {
        severity: 'moderate',
        via: [{ url: 'https://github.com/advisories/GHSA-dddd-eeee-ffff', severity: 'moderate', title: 'B' }],
      },
    },
  };
  const found = parseNpmAudit(report, 'webapp', versionOf);
  assert.equal(found.length, 1);
  assert.equal(found[0].package, 'pkg-a');
  assert.equal(found[0].advisory, 'GHSA-aaaa-bbbb-cccc');
  assert.equal(found[0].version, '1.2.3');
});

test('npm audit：via 为字符串（传递父包）时不误判', () => {
  const report = { vulnerabilities: { 'pkg-c': { severity: 'high', via: ['parent-pkg'] } } };
  const found = parseNpmAudit(report, 'webapp', versionOf);
  assert.equal(found.length, 1);
  assert.equal(found[0].package, 'pkg-c');
});

test('bun audit：展开每个公告并过滤严重度', () => {
  const report = {
    'pkg-d': [
      { url: 'https://github.com/advisories/GHSA-1111-2222-3333', severity: 'high', title: 'D' },
      { url: 'https://github.com/advisories/GHSA-4444-5555-6666', severity: 'low', title: 'E' },
    ],
  };
  const found = parseBunAudit(report, 'daemon', versionOf);
  assert.equal(found.length, 1);
  assert.equal(found[0].advisory, 'GHSA-1111-2222-3333');
  assert.equal(found[0].component, 'daemon');
});
