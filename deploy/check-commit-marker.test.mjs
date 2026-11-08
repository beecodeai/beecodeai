import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { hasMarker, isDocsOnly, isExemptSubject } from './check-commit-marker.mjs';

test('Merge / fixup / squash / Revert 跳过', () => {
  assert.equal(isExemptSubject('Merge branch main'), true);
  assert.equal(isExemptSubject('Merge'), true);
  assert.equal(isExemptSubject('fixup! feat: x'), true);
  assert.equal(isExemptSubject('squash! feat: x'), true);
  assert.equal(isExemptSubject('Revert feat: x'), true);
  assert.equal(isExemptSubject('Mergeable docs'), false);
  assert.equal(isExemptSubject('feat: merge two sources'), false);
});

test('只改文档的提交算豁免', () => {
  assert.equal(isDocsOnly(['docs/development.md']), true);
  assert.equal(isDocsOnly(['README.md', 'LICENSE']), true);
  assert.equal(isDocsOnly(['docs/a.md', 'webapp/src/a.tsx']), false);
  assert.equal(isDocsOnly([]), true);
});

test('标记必须独立一行', () => {
  assert.equal(hasMarker('feat: x\n\nALL_TESTS_PASSED'), true);
  assert.equal(hasMarker('feat: x\n\nrun ALL_TESTS_PASSED now'), false);
  assert.equal(hasMarker('feat: x'), false);
});

function commit(dir, files, message) {
  for (const file of files) {
    writeFileSync(join(dir, file), message + '\n');
  }
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['commit', '-q', '-m', message], { cwd: dir });
}

function makeRepo() {
  const dir = mkdtempSync(join(tmpdir(), 'marker-check-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir });
  execFileSync('git', ['config', 'user.email', 'test@example.org'], { cwd: dir });
  commit(dir, ['base.txt'], 'chore: base\n\nALL_TESTS_PASSED');
  return dir;
}

function runCheck(dir, range) {
  return spawnSync(process.execPath, [join(import.meta.dirname, 'check-commit-marker.mjs'), '--range=' + range], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('缺标记的代码提交被拦', () => {
  const dir = makeRepo();
  commit(dir, ['src.txt'], 'feat: no marker');
  const result = runCheck(dir, 'HEAD~1..HEAD');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /MISSING/);
});

function stageAndCheck(dir, file, content, message) {
  writeFileSync(join(dir, file), content);
  execFileSync('git', ['add', file], { cwd: dir });
  const messageFile = join(dir, 'commit-msg.txt');
  writeFileSync(messageFile, message);
  return spawnSync(process.execPath, [join(import.meta.dirname, 'check-commit-marker.mjs'), '--message-file=' + messageFile], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('钩子模式：代码提交缺标记被拦', () => {
  const result = stageAndCheck(makeRepo(), 'src.txt', 'x\n', 'feat: no marker');
  assert.equal(result.status, 1);
});

test('钩子模式：文档提交豁免，带标记的代码提交通过', () => {
  const docsResult = stageAndCheck(makeRepo(), 'notes.md', 'x\n', 'docs: no marker');
  assert.equal(docsResult.status, 0);
  const codeResult = stageAndCheck(makeRepo(), 'src.txt', 'x\n', 'feat: with marker\n\nALL_TESTS_PASSED');
  assert.equal(codeResult.status, 0);
});

test('带标记的提交通过，文档提交豁免', () => {
  const dir = makeRepo();
  commit(dir, ['src.txt'], 'feat: with marker\n\nALL_TESTS_PASSED');
  commit(dir, ['notes.md'], 'docs: no marker needed');
  const result = runCheck(dir, 'HEAD~2..HEAD');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /PASS/);
});
