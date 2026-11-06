#!/usr/bin/env node
// 提交身份检查：作者与提交人不能是 AI/Agent 身份。
// 只查身份，不查代码正文——claude / codex / DSH 在产品里是运行时名字，正文出现是正常的。
// 用法：
//   node deploy/check-commit-identity.mjs --range=origin/main..HEAD
//   node deploy/check-commit-identity.mjs --all
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// 整串比较 + 切词比较：'Claude Code'、'OpenAI Codex'、'GPT-Astra' 这类组合名也要拦住。
export const deniedNames = [
  'dsh',
  'ceo',
  'ceo百万',
  'beecodeai',
  'acceptance admin',
  'codex',
  'claude',
  'qwen-coder',
  'copilot',
  'devin',
];
export const deniedTokens = [
  'dsh',
  'ceo',
  'ceo百万',
  'beecodeai',
  'acceptance',
  'codex',
  'claude',
  'qwen',
  'copilot',
  'devin',
  'astra',
  'gpt',
];
export const deniedMailDomains = [
  'localhost',
  'beecodeai.local',
  'example.test',
  'anthropic.com',
  'alibabacloud.com',
];

function domainOf(mail) {
  const at = mail.lastIndexOf('@');
  return at === -1 ? '' : mail.slice(at + 1).toLowerCase();
}

// 按非字母数字、非汉字切词：'Claude Code' -> ['claude','code']
export function tokensOf(name) {
  return name
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fa5]+/)
    .filter(Boolean);
}

export function violations(records) {
  return records.filter((r) => {
    const name = r.name.trim().toLowerCase();
    if (deniedNames.includes(name)) return true;
    if (tokensOf(r.name).some((t) => deniedTokens.includes(t))) return true;
    return deniedMailDomains.includes(domainOf(r.mail));
  });
}

function readRecords(gitArgs) {
  const out = execFileSync('git', ['log', ...gitArgs, '--format=%H%x00%an%x00%ae%x00%cn%x00%ce'], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return out
    .split('\n')
    .filter(Boolean)
    .flatMap((line) => {
      const [sha, an, ae, cn, ce] = line.split('\u0000');
      return [
        { sha, kind: 'author', name: an, mail: ae },
        { sha, kind: 'committer', name: cn, mail: ce },
      ];
    });
}

export function main(argv) {
  const rangeArg = argv.find((a) => a.startsWith('--range='));
  const gitArgs = argv.includes('--all') ? ['--all'] : rangeArg ? [rangeArg.slice('--range='.length)] : ['origin/main..HEAD'];
  let records;
  try {
    records = readRecords(gitArgs);
  } catch {
    console.error('FAIL: 读不到提交身份（参数：' + gitArgs.join(' ') + '）');
    return 1;
  }
  const bad = violations(records);
  if (bad.length > 0) {
    for (const r of bad) console.log('AI-IDENTITY ' + r.sha.slice(0, 7) + ' ' + r.kind + ' ' + r.name + ' <' + r.mail + '>');
    console.error('FAIL: ' + bad.length + ' AI/Agent identit(ies); 提交人不能是 AI 名称。');
    return 1;
  }
  console.log('PASS: commit identities clean (' + records.length + ' checked).');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
