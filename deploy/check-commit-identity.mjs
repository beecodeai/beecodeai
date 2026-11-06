#!/usr/bin/env node
// 提交身份检查：作者与提交人不能是 AI/Agent 身份。
// 只查身份，不查代码正文——claude / codex / DSH 在产品里是运行时名字，正文出现是正常的。
// 用法：
//   node deploy/check-commit-identity.mjs --range=origin/main..HEAD
//   node deploy/check-commit-identity.mjs --all
//   node deploy/check-commit-identity.mjs --all --denylist=/etc/beecodeai-ci/identity-denylist.txt
// 私有身份项不进仓库：通过 --denylist 指定仓库外清单（一行一个名字，# 开头忽略）。
// 显式指定的清单读不到或为空时退出码 2——配置错误不能被当成"检查通过"。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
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

// 仓库外清单：一行一个名字，空行与 # 开头的行忽略。
export function parseDenylist(text) {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'));
}

// extraNames 来自仓库外清单：整串比较加进 deniedNames，切词比较加进 deniedTokens。
export function violations(records, extraNames = []) {
  const names = deniedNames.concat(extraNames.map((n) => n.toLowerCase()));
  const tokens = deniedTokens.concat(extraNames.flatMap((n) => tokensOf(n)));
  return records.filter((r) => {
    const name = r.name.trim().toLowerCase();
    if (names.includes(name)) return true;
    if (tokensOf(r.name).some((t) => tokens.includes(t))) return true;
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
  const denylistArg = argv.find((a) => a.startsWith('--denylist='));
  const gitArgs = argv.includes('--all') ? ['--all'] : rangeArg ? [rangeArg.slice('--range='.length)] : ['origin/main..HEAD'];
  // 先校验清单再读提交：配置错误应当先报，不能等到读完 git 才发现。
  // 显式指定了清单就必须读到且非空：读不到/为空是配置错误，不能退化成本地默认规则。
  let extraNames = [];
  if (denylistArg) {
    const path = denylistArg.slice('--denylist='.length);
    try {
      extraNames = parseDenylist(readFileSync(path, 'utf8'));
    } catch {
      console.error('FAIL: 读不到身份清单（' + path + '）；已显式指定，不退回内置规则。');
      return 2;
    }
    if (extraNames.length === 0) {
      console.error('FAIL: 身份清单为空（' + path + '）；已显式指定，不退回内置规则。');
      return 2;
    }
  }
  let records;
  try {
    records = readRecords(gitArgs);
  } catch {
    console.error('FAIL: 读不到提交身份（参数：' + gitArgs.join(' ') + '）');
    return 1;
  }
  const bad = violations(records, extraNames);
  if (bad.length > 0) {
    for (const r of bad) console.log('AI-IDENTITY ' + r.sha.slice(0, 7) + ' ' + r.kind + ' ' + r.name + ' <' + r.mail + '>');
    console.error('FAIL: ' + bad.length + ' AI/Agent identit(ies); 提交人不能是 AI 名称。');
    return 1;
  }
  console.log(
    'PASS: commit identities clean (' + records.length + ' checked; denylist entries: ' + extraNames.length + ').',
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}
