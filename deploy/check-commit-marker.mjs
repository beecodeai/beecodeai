#!/usr/bin/env node
// 提交信息测试标记检查：CI 与 commit-msg 钩子共用同一套规则，避免两边漂移、也避免 --no-verify 绕过。
// 用法：node deploy/check-commit-marker.mjs --range=origin/main..HEAD（CI）
//       node deploy/check-commit-marker.mjs --message-file=<path>（commit-msg 钩子）
// 两种入口同一套规则：Merge / fixup! / squash! / Revert 跳过；只改文档的提交不需要标记。
// 注意：squash 合并产生的主干提交不带这个标记，检查范围不要跨过主干合并（正常 PR 的 origin/main..HEAD 不含主干提交）。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const MARKER = 'ALL_TESTS_PASSED';

export function isExemptSubject(subject) {
  return /^Merge( |$)/.test(subject) || /^(fixup|squash)! /.test(subject) || /^Revert /.test(subject);
}

export function isDocsOnly(files) {
  if (files.length === 0) return true;
  return files.every((file) => file.startsWith('docs/') || /\.md$/.test(file) || file === 'LICENSE' || file === 'NOTICE');
}

export function hasMarker(body) {
  return body.split('\n').some((line) => line === MARKER);
}

function git(args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

export function main(argv) {
  // 钩子模式：只查这次提交；改动从暂存区取，所以文档提交同样豁免。
  const messageFile = (argv.find((a) => a.startsWith('--message-file=')) || '').slice('--message-file='.length);
  if (messageFile) {
    const body = readFileSync(messageFile, 'utf8');
    const subject = body.split('\n')[0] || '';
    if (isExemptSubject(subject)) return 0;
    if (isDocsOnly(git(['diff', '--cached', '--name-only']).split('\n').filter(Boolean))) return 0;
    if (hasMarker(body)) {
      console.log('PASS: 提交信息带测试标记。');
      return 0;
    }
    console.error('FAIL: 提交信息缺 ' + MARKER + '（独立一行）。跑完测试后再提交；纯文档提交不需要。');
    return 1;
  }
  const range = (argv.find((a) => a.startsWith('--range=')) || '').slice('--range='.length) || 'origin/main..HEAD';
  let log;
  try {
    log = git(['log', '--format=%H%x1f%s%x1f%B%x1e', range]);
  } catch {
    console.error('FAIL: 读不到提交（范围：' + range + '）');
    return 2;
  }
  const commits = log
    .split('\u001e')
    .map((record) => record.replace(/^\n+/, ''))
    .filter(Boolean)
    .map((record) => {
      const parts = record.split('\u001f');
      return { sha: parts[0], subject: parts[1] || '', body: parts[2] || '' };
    });
  const missing = [];
  let exempt = 0;
  for (const commit of commits) {
    if (isExemptSubject(commit.subject)) { exempt += 1; continue; }
    let files;
    try {
      files = git(['diff-tree', '--root', '--no-commit-id', '--name-only', '-r', commit.sha])
        .split('\n')
        .filter(Boolean);
    } catch {
      console.error('FAIL: 读不到提交改动（' + commit.sha.slice(0, 7) + '）');
      return 2;
    }
    if (isDocsOnly(files)) { exempt += 1; continue; }
    if (!hasMarker(commit.body)) missing.push(commit.sha.slice(0, 7) + ' ' + commit.subject);
  }
  if (missing.length > 0) {
    for (const line of missing) console.error('MISSING ' + line);
    console.error('FAIL: ' + missing.length + ' 个提交缺少 ' + MARKER + '；跑完测试后在提交信息里加独立一行。纯文档提交不需要。');
    return 1;
  }
  console.log('PASS: ' + (commits.length - exempt) + ' 个提交带测试标记（跳过 ' + exempt + ' 个豁免提交）。');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
