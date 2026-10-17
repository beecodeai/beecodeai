#!/usr/bin/env node
// OSS 就绪本地门禁：扫描密钥、个人邮箱与私有词表。
// 只防手滑，不是硬门禁；可以用 git commit --no-verify 绕过。
// 用法：
//   node deploy/oss-preflight.mjs            # 检查暂存文件（pre-commit 默认）
//   node deploy/oss-preflight.mjs --all      # 检查全部已跟踪文件
//   node deploy/oss-preflight.mjs --denylist=<path>
// 私有词表默认读 .git/beecodeai-oss-denylist.txt，也可用 OSS_DENYLIST_FILE；
// 词表本身不能提交进仓库。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';

const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
const args = process.argv.slice(2);
const checkAll = args.includes('--all');
const denylistArg = args.find((a) => a.startsWith('--denylist='));
const denylistPath = denylistArg
  ? denylistArg.slice('--denylist='.length)
  : process.env.OSS_DENYLIST_FILE
    || execFileSync('git', ['rev-parse', '--git-path', 'beecodeai-oss-denylist.txt'], { encoding: 'utf8' }).trim();

let denylist = [];
try {
  denylist = readFileSync(isAbsolute(denylistPath) ? denylistPath : resolve(root, denylistPath), 'utf8')
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'));
} catch {
  denylist = [];
}

// 1) 密钥：只匹配精确格式，不用泛化 sk- 前缀（会误伤 sk-agent-session 这类标识符）。
const secretPatterns = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['deepseek-key', /(?<![A-Za-z0-9])sk-[0-9a-f]{20,}(?![A-Za-z0-9])/],
  ['mimo-key', /(?<![A-Za-z0-9])tp-[A-Za-z0-9]{20,}(?![A-Za-z0-9])/],
  ['aws-akid', /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['github-pat', /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ['github-fine-pat', /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9])/],
  ['slack-token', /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9])/],
];
// 2) 邮箱：只拦个人邮箱服务域，避免误伤 git@github.com / foo@bar.com 这类占位。
const personalMail = /@(qq|163|126|sina|sohu|foxmail|gmail|outlook|hotmail|live|icloud|yahoo|me)\.(com|cn|net)\b/i;
// 3) IP / 主机名不做泛化规则，只查私有词表；匹配边界用「前后不是字母数字」，
//    不能用 \b（下划线紧贴的名字会漏）。
const escapeRe = (s) => s.replace(/[^A-Za-z0-9]/g, (m) => '\\' + m);
const denyRules = denylist.map((t) => [t, new RegExp('(?<![A-Za-z0-9])' + escapeRe(t) + '(?![A-Za-z0-9])', 'i')]);
const binaryExt = /\.(png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|bz2|xz|7z|rar|exe|dll|so|dylib|node|wasm|mp[34]|mov|webm|ogg|mp3|wav|db|sqlite|sqlite3|jar|apk|aab)$/i;

const files = (checkAll
  ? execFileSync('git', ['ls-files'], { encoding: 'utf8' }).split('\n')
  : execFileSync('git', ['diff', '--cached', '--name-only', '--diff-filter=ACM'], { encoding: 'utf8' }).split('\n')
).filter(Boolean);

let hits = 0;
for (const file of files) {
  if (binaryExt.test(file)) continue;
  let text;
  try {
    text = readFileSync(resolve(root, file), 'utf8');
  } catch {
    continue;
  }
  if (text.includes('\u0000')) continue;
  for (const [name, re] of secretPatterns) {
    if (re.test(text)) {
      console.log('SECRET ' + name + ' ' + file);
      hits += 1;
    }
  }
  if (personalMail.test(text)) {
    const found = text.match(new RegExp(personalMail.source, 'gi')) || [];
    console.log('EMAIL ' + (found[0] || '').replace(/^[^@]*/, '***') + ' ' + file);
    hits += 1;
  }
  for (const [term, re] of denyRules) {
    if (re.test(text)) {
      console.log('DENY ' + term + ' ' + file);
      hits += 1;
    }
  }
}

const mode = checkAll ? 'tracked files' : 'staged files';
if (hits > 0) {
  console.error('FAIL: ' + hits + ' hit(s) across ' + files.length + ' ' + mode + '.');
  console.error('Fix the reported lines; --no-verify is only for genuine emergencies.');
  process.exit(1);
}
console.log('PASS: clean (' + files.length + ' ' + mode + ', denylist entries: ' + denylist.length + ').');
