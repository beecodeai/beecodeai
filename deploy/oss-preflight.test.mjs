import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scanContent } from './oss-preflight.mjs';

// 用虚构词做夹具：真实业务名和词表都不进仓库。
const CAMEL_TERM = 'exampleBrand';
const UNDERSCORE_TERM = 'demo_host';
// 邮箱拼接只是不让扫描器把本文件自己当成命中；qq.com 是公开邮箱域，不是私有信息。
const PERSONAL_DOMAIN = 'qq' + '.com';

test('denylist 命中 camelCase（回归）', () => {
  assert.ok(scanContent('const ' + CAMEL_TERM + 'Mention = 1', [CAMEL_TERM]).includes('DENY ' + CAMEL_TERM));
});

test('denylist 命中下划线紧贴的名字', () => {
  assert.ok(scanContent('computer_' + UNDERSCORE_TERM + ' = 1', [UNDERSCORE_TERM]).includes('DENY ' + UNDERSCORE_TERM));
});

test('个人邮箱命中', () => {
  assert.ok(scanContent('mail = "user@' + PERSONAL_DOMAIN + '"', []).some((h) => h.startsWith('EMAIL')));
});

test('精确密钥格式命中', () => {
  assert.ok(scanContent('key = "sk-' + '0'.repeat(32) + '"', []).some((h) => h.includes('deepseek-key')));
});

test('干净文本不误报', () => {
  assert.equal(scanContent('const exampleMention = 1', [CAMEL_TERM]).length, 0);
});
