#!/usr/bin/env node
// OSS 就绪门禁：私有词表、个人邮箱、密钥。
// 用法：
//   node deploy/oss-preflight.mjs                 # 暂存文件（pre-commit）
//   node deploy/oss-preflight.mjs --all           # 当前跟踪文件 + 路径
//   node deploy/oss-preflight.mjs --history       # 全部可达 blob + 历史路径
//   node deploy/oss-preflight.mjs --range=origin/main   # 本分支引入的对象 + 路径
//   node deploy/oss-preflight.mjs --range=origin/main --messages
//   node deploy/oss-preflight.mjs --all --history --messages   # 夜间全量
// 私有词表默认读 .git/beecodeai-oss-denylist.txt，也可用 OSS_DENYLIST_FILE 或 --denylist。
// 显式指定的词表读不到或为空 -> 直接失败（退出码 2），不退化成 0 条通过。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// 1) 密钥：精确格式，不用泛化 sk- 前缀（会误伤 sk-agent-session 这类标识符）。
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

// 3) 词表用子串匹配（覆盖 camelCase 与下划线紧贴的名字）。
// 命中只输出序号，不输出词本身——失败日志也不能泄露词表内容。
// checkEmail=false 用于提交信息：作者邮箱随 git 元数据公开，身份由 check-commit-identity 判定。
// 假值约定：命中值本身带 TEST_ONLY_FAKE 或 CANARY 标记就跳过该条命中。
// 只看这一次命中的值，不影响同一行其它内容（词表、邮箱、别的密钥照常检查）。
const fakeMark = /test_?only_?fake|canary/i;

export function scanContent(text, denylist, { checkEmail = true } = {}) {
  const hits = [];
  for (const [name, re] of secretPatterns) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    for (const match of text.matchAll(global)) {
      if (fakeMark.test(match[0])) continue;
      hits.push('SECRET ' + name);
      break;
    }
  }
  if (checkEmail && personalMail.test(text)) {
    const found = text.match(new RegExp(personalMail.source, 'gi')) || [];
    hits.push('EMAIL ' + (found[0] || '').replace(/^[^@]*/, '***'));
  }
  const lower = text.toLowerCase();
  denylist.forEach((term, index) => {
    if (term && lower.includes(term.toLowerCase())) hits.push('DENY #' + (index + 1));
  });
  return hits;
}

// 路径本身也可能带私有词：输出前把命中的片段替换成 ***。
export function maskPath(path, denylist) {
  let out = path;
  for (const term of denylist) {
    if (!term) continue;
    const re = new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    out = out.replace(re, '***');
  }
  return out;
}

// 返回 { terms, error }：显式指定的词表读不到或为空由调用方判失败。
export function readDenylist(pathPath) {
  try {
    const terms = readFileSync(pathPath, 'utf8')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s && !s.startsWith('#'));
    return { terms, error: terms.length === 0 ? '词表为空' : null };
  } catch (error) {
    return { terms: [], error: '读不到词表：' + (error && error.code ? error.code : 'unknown') };
  }
}

function git(root, args, options = {}) {
  return execFileSync('git', args, { cwd: root, maxBuffer: 512 * 1024 * 1024, ...options });
}

function listBlobs(root, revArgs) {
  const lines = git(root, ['rev-list', '--objects', ...revArgs], { encoding: 'utf8' }).split('\n').filter(Boolean);
  const pathOf = new Map();
  for (const line of lines) {
    const space = line.indexOf(' ');
    const sha = space === -1 ? line : line.slice(0, space);
    const path = space === -1 ? '' : line.slice(space + 1);
    if (!pathOf.has(sha)) pathOf.set(sha, path);
  }
  const shas = [...pathOf.keys()];
  if (shas.length === 0) return [];
  const types = new Map(
    git(root, ['cat-file', '--batch-check'], { input: shas.join('\n'), encoding: 'utf8' })
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, type] = line.split(' ');
        return [sha, type];
      }),
  );
  return shas.filter((sha) => types.get(sha) === 'blob').map((sha) => ({ sha, path: pathOf.get(sha) || '' }));
}

// 历史路径必须单独枚举：rev-list --objects 对同内容的改名/复制只保留一个路径，
// merge commit 的逐父差异默认也不输出（-m），-z 避免中文/特殊字符被引号转义。
function listHistoryPaths(root, revArgs) {
  // 读不到历史路径就让上层失败（退出码 2），不能把"没查成"表现成"没问题"。
  const out = git(root, ['log', '--raw', '--no-renames', '-m', '-z', '--format=', ...revArgs], { encoding: 'utf8' });
  const tokens = out.split('\u0000');
  const paths = [];
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i].startsWith(':')) {
      const path = tokens[i + 1];
      if (path) paths.push(path);
    }
  }
  return paths;
}

function report({ hits, stats, denylist, label }) {
  const summary =
    'files=' + stats.files + ', blobs=' + stats.blobs + ', paths=' + stats.paths + ', messages=' + stats.messages +
    ', skipped=' + stats.skipped + ', denylist entries: ' + denylist.length;
  if (hits > 0) {
    console.error('FAIL: ' + hits + ' hit(s) (' + summary + ').');
    return 1;
  }
  const suffix = stats.skipped > 0 ? ' 未检查 ' + stats.skipped + ' 个二进制' : '';
  console.log('PASS: clean (' + label + '; ' + summary + ')' + suffix + '.');
  return 0;
}

export function main(argv) {
  const root = git(process.cwd(), ['rev-parse', '--show-toplevel'], { encoding: 'utf8' }).trim();
  const checkAll = argv.includes('--all');
  const checkHistory = argv.includes('--history');
  const checkMessages = argv.includes('--messages');
  const rangeArg = argv.find((a) => a.startsWith('--range='));
  const range = rangeArg ? rangeArg.slice('--range='.length) : '';
  const denylistArg = argv.find((a) => a.startsWith('--denylist='));
  const explicit = Boolean(denylistArg || process.env.OSS_DENYLIST_FILE);
  const denylistPath = denylistArg
    ? denylistArg.slice('--denylist='.length)
    : process.env.OSS_DENYLIST_FILE
      || git(root, ['rev-parse', '--git-path', 'beecodeai-oss-denylist.txt'], { encoding: 'utf8' }).trim();
  const loaded = readDenylist(isAbsolute(denylistPath) ? denylistPath : resolve(root, denylistPath));
  if (explicit && loaded.error) {
    console.error('FAIL: ' + loaded.error + '（' + denylistPath + '）—— 配置错误不是"没问题"。');
    return 2;
  }
  const denylist = loaded.terms;

  const stats = { files: 0, blobs: 0, paths: 0, messages: 0, skipped: 0 };
  const emit = (hit, where) => console.log(hit + ' ' + where);

  let hits = 0;
  const scanPath = (path, where) => {
    stats.paths += 1;
    for (const hit of scanContent(path, denylist, { checkEmail: false })) {
      emit(hit, maskPath(path, denylist) + (where || '') + ' (path)');
      hits += 1;
    }
  };
  // 批量读取：逐个 cat-file 会起上万个进程（实测 29k blob 要 110 秒），
  // 用 cat-file --batch 一次喂一批，耗时降到秒级。
  const scanBlobBatch = (items) => {
    const BATCH = 2000;
    for (let i = 0; i < items.length; i += BATCH) {
      const chunk = items.slice(i, i + BATCH);
      const out = git(root, ['cat-file', '--batch'], { input: chunk.map((x) => x.sha).join('\n') + '\n' });
      let offset = 0;
      for (const item of chunk) {
        const nl = out.indexOf(10, offset);
        if (nl === -1) break;
        const header = out.slice(offset, nl).toString('utf8');
        const parts = header.split(' ');
        const size = Number(parts[2]);
        const start = nl + 1;
        const end = start + (Number.isFinite(size) ? size : 0);
        const body = out.slice(start, end);
        offset = end + 1;
        const shown = maskPath(item.path || item.sha.slice(0, 7), denylist);
        if (body.includes(0)) {
          stats.skipped += 1;
          console.log('SKIP ' + shown + ' (binary, 未检查)');
          continue;
        }
        stats.blobs += 1;
        for (const hit of scanContent(body.toString('utf8'), denylist)) {
          emit(hit, shown + '@' + item.sha.slice(0, 7));
          hits += 1;
        }
      }
    }
  };

  const revArgs = range ? [range + '..HEAD'] : ['--all'];

  // 当前树 / 暂存区
  if (!range && !checkHistory) {
    // -z：中文/空格路径不被引号转义，否则 readFileSync 打不开会被静默跳过。
    const files = (checkAll
      ? git(root, ['ls-files', '-z'], { encoding: 'utf8' })
      : git(root, ['diff', '--cached', '--name-only', '-z', '--diff-filter=ACM'], { encoding: 'utf8' })
    ).split('\u0000').filter(Boolean);
    for (const file of files) {
      stats.files += 1;
      scanPath(file);
      if (binaryExt.test(file)) {
        stats.skipped += 1;
        console.log('SKIP ' + maskPath(file, denylist) + ' (binary, 未检查)');
        continue;
      }
      let text;
      try {
        text = readFileSync(resolve(root, file), 'utf8');
      } catch {
        stats.skipped += 1;
        console.log('SKIP ' + maskPath(file, denylist) + ' (读不到, 未检查)');
        continue;
      }
      if (text.includes('\u0000')) {
        stats.skipped += 1;
        console.log('SKIP ' + maskPath(file, denylist) + ' (binary, 未检查)');
        continue;
      }
      stats.blobs += 1;
      for (const hit of scanContent(text, denylist)) {
        emit(hit, maskPath(file, denylist));
        hits += 1;
      }
    }
  }

  // 历史对象
  if (range || checkHistory) {
    try {
      const blobs = listBlobs(root, revArgs);
      scanBlobBatch(blobs);
      for (const path of listHistoryPaths(root, revArgs)) scanPath(path, '@history');
    } catch (error) {
      console.error('FAIL: 读取历史对象失败（' + (error && error.message ? error.message.split('\n')[0] : 'unknown') + '）—— 没查成不等于没问题。');
      return 2;
    }
  }

  // 提交信息
  if (checkMessages) {
    const args = ['log', '--format=%H%x1f%B%x1e', ...(range ? [range + '..HEAD'] : ['--all'])];
    let out = '';
    try {
      out = git(root, args, { encoding: 'utf8' });
    } catch (error) {
      console.error('FAIL: 读取提交信息失败（' + (error && error.message ? error.message.split('\n')[0] : 'unknown') + '）—— 没查成不等于没问题。');
      return 2;
    }
    const records = out.split('\u001e').map((s) => s.trim()).filter(Boolean);
    for (const record of records) {
      stats.messages += 1;
      const sep = record.indexOf('\u001f');
      const sha = sep === -1 ? '' : record.slice(0, sep);
      const body = sep === -1 ? record : record.slice(sep + 1);
      for (const hit of scanContent(body, denylist, { checkEmail: false })) {
        emit(hit, sha.slice(0, 7) + ' (commit message)');
        hits += 1;
      }
    }
  }

  const label = range ? 'range ' + range + '..HEAD' : checkHistory ? 'history' : checkAll ? 'tracked files' : 'staged files';
  return report({ hits, stats, denylist, label });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) process.exit(main(process.argv.slice(2)));