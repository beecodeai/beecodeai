#!/usr/bin/env node
// 提交身份检查：作者与提交人不能是 AI/Agent 身份。
// 只查身份，不查代码正文——claude / codex 在产品里是运行时名字，正文出现是正常的。
// 用法：
//   node deploy/check-commit-identity.mjs --range=origin/main..HEAD
//   node deploy/check-commit-identity.mjs --all
//   node deploy/check-commit-identity.mjs --pending   # 即将写入的身份（pre-commit 用）
//   node deploy/check-commit-identity.mjs --all --denylist=/etc/beecodeai-ci/identity-denylist.txt
// 内置名单只放主流 Agent 名称；私有身份项用 --denylist 或环境变量 IDENTITY_DENYLIST_FILE 指定仓库外清单。
// 显式 --denylist 读不到或为空时退出码 2（配置错误不算"检查通过"）；环境变量指定的清单不存在或为空时跳过。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// 整串比较 + 切词比较：'Claude Code'、'OpenAI Codex' 这类组合名也要拦住。
// 只放主流 Agent 名称：开源贡献者本地没有内部清单，默认规则对他们也要有意义。
export const deniedNames = [
  'claude',
  'claude code',
  'codex',
  'openai codex',
  'copilot',
  'github copilot',
  'cursor',
  'devin',
  'windsurf',
  'aider',
  'cline',
  'gemini',
  'qwen-coder',
];
export const deniedTokens = [
  'claude',
  'codex',
  'copilot',
  'cursor',
  'devin',
  'windsurf',
  'aider',
  'cline',
  'gemini',
  'qwen',
  'gpt',
  'openai',
];
// 占位域 + 主流 AI 厂商域；内部域名走外部清单。
export const deniedMailDomains = ['localhost', 'example.test', 'anthropic.com', 'alibabacloud.com'];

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

// 即将写入的提交身份：pre-commit 里读 git 实际会用的 author/committer（-c 与 GIT_*_NAME 都已生效）。
function readPendingRecords() {
  return [
    ['author', 'GIT_AUTHOR_IDENT'],
    ['committer', 'GIT_COMMITTER_IDENT'],
  ].map(([kind, ident]) => {
    const out = execFileSync('git', ['var', ident], { encoding: 'utf8' }).trim();
    const match = /^(.*) <([^>]*)> \d+ [+-]\d{4}$/.exec(out);
    if (!match) throw new Error('无法解析 ' + ident + '：' + out);
    return { sha: 'pending', kind, name: match[1], mail: match[2] };
  });
}

export function main(argv) {
  const pending = argv.includes('--pending');
  const rangeArg = argv.find((a) => a.startsWith('--range='));
  const denylistArg = argv.find((a) => a.startsWith('--denylist='));
  const gitArgs = argv.includes('--all') ? ['--all'] : rangeArg ? [rangeArg.slice('--range='.length)] : ['origin/main..HEAD'];
  // 先校验清单再读提交：配置错误应当先报，不能等到读完 git 才发现。
  // 显式 --denylist（CI）必须读到且非空；环境变量清单（本地可选）不存在或为空时跳过。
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
  } else if (process.env.IDENTITY_DENYLIST_FILE) {
    try {
      extraNames = parseDenylist(readFileSync(process.env.IDENTITY_DENYLIST_FILE, 'utf8'));
    } catch {
      extraNames = [];
    }
  }
  let records;
  if (pending) {
    try {
      records = readPendingRecords();
    } catch (error) {
      console.error('FAIL: 读不到待提交身份（' + (error instanceof Error ? error.message : String(error)) + '）');
      return 1;
    }
  } else {
    try {
      records = readRecords(gitArgs);
    } catch {
      console.error('FAIL: 读不到提交身份（参数：' + gitArgs.join(' ') + '）');
      return 1;
    }
  }
  const bad = violations(records, extraNames);
  if (bad.length > 0) {
    for (const r of bad) console.log('AI-IDENTITY ' + r.sha.slice(0, 7) + ' ' + r.kind + ' ' + r.name + ' <' + r.mail + '>');
    console.error('FAIL: ' + bad.length + ' AI/Agent identit(ies); 提交人不能是 AI 名称。');
    if (pending) console.error('提交用仓库既有身份（git config user.name / user.email），不要用 -c 覆盖。');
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
