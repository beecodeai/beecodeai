#!/usr/bin/env node
// 依赖公告检查：npm audit（webapp）+ bun audit（server/daemon），出现 critical/high 即红。
// 没有白名单、没有登记表——红项只能靠升级或替换消失。
// 用法：node deploy/ci/check-dependencies.mjs --mode full --components webapp,server,daemon
// 退出码：0 通过；1 存在未处置的 critical/high；2 查询失败或输出解析失败（不等于干净）。
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const BLOCKING = new Set(['critical', 'high']);

function advisoryId(url) {
  if (!url) return '';
  const m = String(url).match(/GHSA-[a-z0-9-]+/i);
  return m ? m[0] : String(url);
}

// npm audit --json：vulnerabilities[pkg] = { severity, via: [...] }
export function parseNpmAudit(report, component, versionOf) {
  const out = [];
  for (const [name, v] of Object.entries(report.vulnerabilities || {})) {
    const via = (v.via || []).filter((x) => x && typeof x === 'object');
    const blocking = via.filter((x) => BLOCKING.has(String(x.severity || v.severity)));
    if (blocking.length === 0 && !BLOCKING.has(String(v.severity))) continue;
    for (const x of blocking.length ? blocking : [{ severity: v.severity, url: '' }]) {
      out.push({
        component,
        package: name,
        version: versionOf(name),
        advisory: advisoryId(x.url),
        severity: String(x.severity || v.severity),
        title: x.title || '',
      });
    }
  }
  return out;
}

// bun audit --json：{ pkg: [ { url, severity, vulnerable_versions } ] }
export function parseBunAudit(report, component, versionOf) {
  const out = [];
  for (const [name, list] of Object.entries(report)) {
    for (const a of list || []) {
      const severity = String(a.severity || '');
      if (!BLOCKING.has(severity)) continue;
      out.push({
        component,
        package: name,
        version: versionOf(name),
        advisory: advisoryId(a.url),
        severity,
        title: a.title || '',
      });
    }
  }
  return out;
}

function readVersion(component, pkg) {
  const candidates = [
    join(component, 'node_modules', pkg, 'package.json'),
    join(component, 'node_modules', ...pkg.split('/'), 'package.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      return JSON.parse(readFileSync(file, 'utf8')).version || '';
    } catch {
      /* ignore */
    }
  }
  return '';
}

function runAudit(component) {
  // 有漏洞时 audit 退出码非 0，但 stdout 仍是有效 JSON——所以用 spawnSync 取输出，
  // 只在"拿不到可解析结果"时判为查询失败。
  const args = component === 'webapp' ? ['audit', '--package-lock-only', '--ignore-scripts', '--json'] : ['audit', '--json'];
  const bin = component === 'webapp' ? 'npm' : 'bun';
  const res = spawnSync(bin, args, { cwd: component, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const raw = (res.stdout || '').trim();
  if (!raw) throw new Error((res.stderr || '').trim().split('\n').slice(-1)[0] || bin + ' audit 无输出');
  const parsed = JSON.parse(raw);
  // npm/bun 在查询失败时会回 {"error":{...}} 且退出码非 0——这不是"没有漏洞"。
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.error) {
    const detail = parsed.error.summary || parsed.error.code || JSON.stringify(parsed.error).slice(0, 120);
    throw new Error('audit 返回错误：' + detail);
  }
  if (component === 'webapp' && (!parsed.vulnerabilities || typeof parsed.vulnerabilities !== 'object')) {
    throw new Error('npm audit 输出缺少 vulnerabilities 字段');
  }
  return parsed;
}

export function main(argv) {
  const componentsArg = argv.find((a) => a.startsWith('--components='));
  const components = (componentsArg ? componentsArg.slice('--components='.length) : 'webapp,server,daemon')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const findings = [];
  for (const component of components) {
    let report;
    try {
      report = runAudit(component);
    } catch (error) {
      // 审计命令本身失败（网络、解析、锁文件损坏）——这是"没查成"，不是"没问题"。
      console.error('FAIL: ' + component + ' 依赖公告查询失败：' + (error && error.message ? error.message.split('\n')[0] : 'unknown'));
      console.error('查询失败不等于干净；请检查网络/锁文件后重跑。');
      return 2;
    }
    const versionOf = (pkg) => readVersion(component, pkg);
    findings.push(
      ...(component === 'webapp' ? parseNpmAudit(report, component, versionOf) : parseBunAudit(report, component, versionOf)),
    );
  }

  const seen = new Set();
  const unique = findings.filter((f) => {
    const key = [f.component, f.package, f.version, f.advisory].join('|');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });

  if (unique.length === 0) {
    console.log('PASS: no critical/high advisories (' + components.join(',') + ').');
    return 0;
  }
  for (const f of unique) {
    console.log(f.severity.toUpperCase() + ' ' + f.component + ' ' + f.package + '@' + (f.version || '?') + ' ' + f.advisory + ' ' + f.title);
  }
  console.error('FAIL: ' + unique.length + ' critical/high advisor(ies); 升级或替换后才能转绿（不允许登记放行）。');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exit(main(process.argv.slice(2)));
}