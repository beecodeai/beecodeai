#!/usr/bin/env node
// OSS 就绪本地门禁：扫描密钥、个人邮箱与私有词表。
// 只防手滑，不是硬门禁；可以用 git commit --no-verify 绕过。
// 用法：
//   node deploy/oss-preflight.mjs            # 检查暂存文件（pre-commit 默认）
//   node deploy/oss-preflight.mjs --all      # 检查全部已跟踪文件
//   node deploy/oss-preflight.mjs --range=origin/main
//     # 检查本分支引入的全部内容（逐提交的 blob，含中间版本与被删文件）
//   node deploy/oss-preflight.mjs --denylist=<path>
// 私有词表默认读 .git/beecodeai-oss-denylist.txt，也可用 OSS_DENYLIST_FILE；
// 词表本身不能提交进仓库。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 1) 密钥：只匹配精确格式，不用泛化 sk- 前缀（会误伤 sk-agent-session 这类标识符）。
export const secretPatterns = [
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['deepseek-key', /(?<![A-Za-z0-9])sk-[0-9a-f]{20,}(?![A-Za-z0-9])/],
  ['mimo-key', /(?<![A-Za-z0-9])tp-[A-Za-z0-9]{20,}(?![A-Za-z0-9])/],
  ['aws-akid', /(?<![A-Za-z0-9])AKIA[0-9A-Z]{16}(?![A-Za-z0-9])/],
  ['github-pat', /(?<![A-Za-z0-9])ghp_[A-Za-z0-9]{36}(?![A-Za-z0-9])/],
  ['github-fine-pat', /(?<![A-Za-z0-9])github_pat_[A-Za-z0-9_]{20,}(?![A-Za-z0-9])/],
  ['slack-token', /(?<![A-Za-z0-9])xox[baprs]-[A-Za-z0-9-]{10,}(?![A-Za-z0-9])/],
];
// 2) 邮箱：只拦个人邮箱服务域，避免误伤 git@github.com / foo@bar.com 这类占位。
export const personalMail = /@(qq|163|126|sina|sohu|foxmail|gmail|outlook|hotmail|live|icloud|yahoo|me)\.(com|cn|net)\b/i;
export const binaryExt = /\.(png|jpe?g|gif|webp|ico|bmp|avif|woff2?|ttf|otf|eot|pdf|zip|gz|tgz|tar|bz2|xz|7z|rar|exe|dll|so|dylib|node|wasm|mp[34]|mov|webm|ogg|mp3|wav|db|sqlite|sqlite3|jar|apk|aab)$/i;

// 3) 私有词表用子串匹配：能覆盖 camelCase 与下划线紧贴的名字。
//    词表是「绝不允许出现」的名单，宁可多报不可漏报。
export function scanContent(text, denylist) {
  const hits = [];
  for (const [name, re] of secretPatterns) {
    if (re.test(text)) hits.push('SECRET ' + name);
  }
  if (personalMail.test(text)) {
    const found = text.match(new RegExp(personalMail.source, 'gi')) || [];
    hits.push('EMAIL ' + (found[0] || '').replace(/^[^@]*/, '***'));
  }
  const lower = text.toLowerCase();
  for (const term of denylist) {
    if (term && lower.includes(term.toLowerCase())) hits.push('DENY ' + term);
  }
  return hits;
}

export function readDenylist(path) {
  try {
    return readFileSync(path, 'utf8')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
  } catch {
    return [];
  }
}

export function main(argv) {
  const root = execFileSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const checkAll = argv.includes('--all');
  const rangeArg = argv.find((a) => a.startsWith('--range='));
  const range = rangeArg ? rangeArg.slice('--range='.length) : '';
  const denylistArg = argv.find((a) => a.startsWith('--denylist='));
  const denylistPath = denylistArg
    ? denylistArg.slice('--denylist='.length)
    : process.env.OSS_DENYLIST_FILE
      || execFileSync('git', ['rev-parse', '--git-path', 'beecodeai-oss-denylist.txt'], { encoding: 'utf8' }).trim();
  const denylist = readDenylist(isAbsolute(denylistPath) ? denylistPath : resolve(root, denylistPath));

  if (range) return scanRange({ root, range, denylist });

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
    for (const hit of scanContent(text, denylist)) {
      console.log(hit + ' ' + file);
      hits += 1;
    }
  }

  const mode = checkAll ? 'tracked files' : 'staged files';
  if (hits > 0) {
    console.error('FAIL: ' + hits + ' hit(s) across ' + files.length + ' ' + mode + '.');
    console.error('Fix the reported lines; --no-verify is only for genuine emergencies.');
    return 1;
  }
  console.log('PASS: clean (' + files.length + ' ' + mode + ', denylist entries: ' + denylist.length + ').');
  return 0;
}

// --range：扫本分支引入的全部 blob。rev-list --objects 会列出中间提交产生、
// 后来又被删掉的版本；同一 blob 只扫一次。
function scanRange({ root, range, denylist }) {
  const exec = (args, options = {}) =>
    execFileSync('git', args, { cwd: root, maxBuffer: 64 * 1024 * 1024, ...options });
  let lines;
  try {
    lines = exec(['rev-list', '--objects', range + '..HEAD'], { encoding: 'utf8' }).split('\n').filter(Boolean);
  } catch {
    console.error('FAIL: --range 不可用：' + range);
    return 1;
  }
  const objects = lines.map((line) => {
    const space = line.indexOf(' ');
    return space === -1 ? { sha: line, path: '' } : { sha: line.slice(0, space), path: line.slice(space + 1) };
  });
  if (objects.length === 0) {
    console.log('PASS: clean (no objects in ' + range + '..HEAD, denylist entries: ' + denylist.length + ').');
    return 0;
  }
  const types = new Map(
    exec(['cat-file', '--batch-check'], { input: objects.map((o) => o.sha).join('\n'), encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, type] = line.split(' ');
        return [sha, type];
      }),
  );
  let hits = 0;
  let scanned = 0;
  for (const object of objects) {
    if (types.get(object.sha) !== 'blob') continue;
    const buffer = exec(['cat-file', 'blob', object.sha]);
    if (buffer.includes(0)) continue;
    scanned += 1;
    for (const hit of scanContent(buffer.toString('utf8'), denylist)) {
      console.log(hit + ' ' + (object.path || object.sha.slice(0, 7)) + '@' + object.sha.slice(0, 7));
      hits += 1;
    }
  }
  if (hits > 0) {
    console.error('FAIL: ' + hits + ' hit(s) across ' + scanned + ' blob(s) in ' + range + '..HEAD.');
    return 1;
  }
  console.log('PASS: clean (' + scanned + ' blob(s) in ' + range + '..HEAD, denylist entries: ' + denylist.length + ').');
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(main(process.argv.slice(2)));
