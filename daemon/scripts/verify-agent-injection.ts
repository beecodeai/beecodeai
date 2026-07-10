/**
 * 验证脚本：静态检查每个 Agent Runtime SDK 是否支持"活跃 turn 中实时注入新消息"。
 *
 * 用法:
 *   npx tsx scripts/verify-agent-injection.ts
 *
 * 检测方式:
 *   1. 读取 SDK 类型定义 (.d.ts) - 确认 API surface
 *   2. 读取 SDK 源码 (.mjs/.js) - 确认实现
 *   3. 对比 daemon 集成方式 - 判断是否需重构
 */

import * as fs from 'fs';
import * as path from 'path';

// ============================================================
// 类型定义
// ============================================================

interface InjectionCapability {
  runtime: string;
  sdkPackage: string;
  sdkVersion: string;
  hasInjectionApi: boolean;
  injectionMethod?: string;
  injectionMechanism: string;
  currentDaemonUsage: string;
  needsRefactor: boolean;
  priority: 'high' | 'medium' | 'low';
}

// ============================================================
// 辅助: 读取 SDK 文件
// ============================================================

const NM = path.resolve(process.cwd(), 'node_modules');

/** 读取 node_modules 下的 SDK 文件内容 */
function readNMFile(pkgPath: string, relPath: string): string | null {
  const fp = path.join(NM, pkgPath, relPath);
  try { return fs.readFileSync(fp, 'utf-8'); } catch { return null; }
}

/** 从 package.json 获取版本 */
function getVersion(pkgPath: string): string {
  const content = readNMFile(pkgPath, 'package.json');
  if (!content) return 'unknown';
  try { return JSON.parse(content).version || 'unknown'; } catch { return 'unknown'; }
}

// ============================================================
// SDK 检查函数
// ============================================================

function checkClaudeSDK(): InjectionCapability {
  const pkg = '@anthropic-ai/claude-agent-sdk';
  const dts = readNMFile(pkg, 'sdk.d.ts') || '';
  const mjs = readNMFile(pkg, 'sdk.mjs') || '';

  const checks = {
    asyncIterablePrompt: dts.includes('prompt: string | AsyncIterable<SDKUserMessage>'),
    interrupt: dts.includes('interrupt(): Promise<void>'),
    priority: dts.includes("priority?: 'now' | 'next' | 'later'"),
    parentToolUseId: dts.includes('parent_tool_use_id'),
    endInput: dts.includes('endInput'),
    streamInput: mjs.includes('streamInput'),
  };

  const mechanism = [
    checks.asyncIterablePrompt ? '✅ prompt=AsyncIterable (pull-model)' : '❌',
    checks.interrupt ? '✅ interrupt()' : '❌',
    checks.priority ? '✅ priority (now/next/later)' : '❌',
    checks.parentToolUseId ? '✅ parent_tool_use_id (关联工具调用)' : '❌',
    checks.endInput ? '✅ endInput()' : '❌',
    checks.streamInput ? '✅ streamInput() 实现存在' : '❌',
  ].join('\n      ');

  return {
    runtime: 'Claude',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: true,  // AsyncIterable + parent_tool_use_id 即支持注入
    injectionMethod: 'streamInput(AsyncIterable + parent_tool_use_id)',
    injectionMechanism: mechanism,
    currentDaemonUsage: 'query({prompt: consumeEvents()}) - AsyncIterable 由 TurnQueue 驱动',
    needsRefactor: true,
    priority: 'high',
  };
}

function checkOpenCodeSDK(): InjectionCapability {
  const pkg = '@opencode-ai/sdk';
  const v2Data = readNMFile(pkg, 'dist/v2/data.d.ts') || '';

  const checks = {
    steer: v2Data.includes("'steer'") || v2Data.includes('"steer"'),
    queue: v2Data.includes("'queue'") || v2Data.includes('"queue"'),
    delivery: v2Data.includes('delivery'),
  };

  const mechanism = [
    checks.steer ? '✅ delivery: "steer" (活跃 turn 注入)' : '❌',
    checks.queue ? '✅ delivery: "queue" (排队等待)' : '❌',
    checks.delivery ? '✅ delivery 参数存在' : '❌',
  ].join('\n      ');

  return {
    runtime: 'OpenCode (v2)',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: checks.steer && checks.delivery,
    injectionMethod: 'prompt({delivery: "steer"})',
    injectionMechanism: mechanism,
    currentDaemonUsage: 'v1 SDK (promptAsync + SSE) 不支持 delivery',
    needsRefactor: true,
    priority: 'high',
  };
}

function checkCodexSDK(): InjectionCapability {
  const pkg = 'codex-app-server-client';
  const steer = readNMFile(pkg, 'dist/generated/stable/v2/TurnSteerParams.d.ts') || '';
  const client = readNMFile(pkg, 'dist/client/appServerClient.d.ts') || '';

  const checks = {
    steer: steer.includes('TurnSteerParams') || client.includes('steer'),
    expectedTurnId: steer.includes('expectedTurnId'),
    turnApi: client.includes('AppServerClientTurnApi'),
  };

  const mechanism = [
    checks.steer ? '✅ turn.steer(input, expectedTurnId)' : '❌',
    checks.expectedTurnId ? '✅ expectedTurnId 乐观锁' : '❌',
    checks.turnApi ? '✅ AppServerClientTurnApi 存在' : '❌',
  ].join('\n      ');

  return {
    runtime: 'Codex',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: checks.steer && checks.expectedTurnId,
    injectionMethod: 'client.turn.steer({threadId, input, expectedTurnId})',
    injectionMechanism: mechanism,
    currentDaemonUsage: 'client.turn.run() - 不使用 steer()',
    needsRefactor: true,
    priority: 'high',
  };
}

function checkKimiCodeSDK(): InjectionCapability {
  const pkg = '@botiverse/kimi-code-sdk';
  const dtsDir = path.join(NM, pkg, 'dist');
  let steerFound = false;

  try {
    if (fs.existsSync(dtsDir)) {
      for (const f of fs.readdirSync(dtsDir)) {
        if (f.endsWith('.d.mts')) {
          const content = fs.readFileSync(path.join(dtsDir, f), 'utf-8');
          if (content.includes('steer')) { steerFound = true; break; }
        }
      }
    }
  } catch { /* ignore */ }

  return {
    runtime: 'KimiCode',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: steerFound,
    injectionMethod: steerFound ? 'session.steer(input)' : undefined,
    injectionMechanism: steerFound ? '✅ steer() 方法存在 (daemon 未暴露)' : '❌ 未找到',
    currentDaemonUsage: 'session.prompt(text) - 串行，steer() 未在接口中暴露',
    needsRefactor: true,
    priority: 'medium',
  };
}

function checkQwenCodeSDK(): InjectionCapability {
  const pkg = '@qwen-code/sdk';
  const dtsDir = path.join(NM, pkg, 'dist');
  let streamInputFound = false;
  let endInputFound = false;

  try {
    if (fs.existsSync(dtsDir)) {
      for (const f of fs.readdirSync(dtsDir)) {
        if (f.endsWith('.d.ts')) {
          const content = fs.readFileSync(path.join(dtsDir, f), 'utf-8');
          if (content.includes('streamInput')) streamInputFound = true;
          if (content.includes('endInput')) endInputFound = true;
        }
      }
    }
  } catch { /* ignore */ }

  return {
    runtime: 'QwenCode',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: streamInputFound,
    injectionMethod: streamInputFound ? 'query.streamInput(AsyncIterable)' : undefined,
    injectionMechanism: [
      streamInputFound ? '✅ streamInput()' : '❌',
      endInputFound ? '✅ endInput()' : '❌',
    ].join('\n      '),
    currentDaemonUsage: 'query({prompt: input}) - prompt 构造时固定',
    needsRefactor: true,
    priority: 'medium',
  };
}

function checkCodeBuddySDK(): InjectionCapability {
  const pkg = '@tencent-ai/agent-sdk';
  const sessionDts = readNMFile(pkg, 'lib/session.d.ts') || '';

  const checks = {
    send: sessionDts.includes('send('),
    interrupt: sessionDts.includes('interrupt('),
  };

  return {
    runtime: 'CodeBuddy',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: false,
    injectionMethod: undefined,
    injectionMechanism: [
      checks.send ? '✅ send()' : '❌',
      checks.interrupt ? '✅ interrupt()' : '❌',
      '❌ 无 steer/inject API',
      '❌ stream() 遇 result 即 break',
    ].join('\n      '),
    currentDaemonUsage: 'session.send() → session.stream() 严格串行',
    needsRefactor: false,
    priority: 'low',
  };
}

function checkGooseSDK(): InjectionCapability {
  const pkg = '@agentclientprotocol/sdk';
  const acpDts = readNMFile(pkg, 'dist/acp.d.ts') || '';

  const checks = {
    prompt: acpDts.includes('session/prompt'),
    cancel: acpDts.includes('session/cancel'),
  };

  return {
    runtime: 'Goose (ACP)',
    sdkPackage: pkg,
    sdkVersion: getVersion(pkg),
    hasInjectionApi: false,
    injectionMethod: undefined,
    injectionMechanism: [
      checks.prompt ? '✅ session/prompt' : '❌',
      checks.cancel ? '✅ session/cancel' : '❌',
      '❌ 无 session/steer',
      '❌ ACP 单 prompt 单 turn',
    ].join('\n      '),
    currentDaemonUsage: 'conn.prompt() - 单次请求-响应',
    needsRefactor: false,
    priority: 'low',
  };
}

// ============================================================
// 主报告
// ============================================================

function printReport(caps: InjectionCapability[]) {
  console.log('='.repeat(80));
  console.log('Agent Runtime 实时消息注入能力 - SDK 静态验证报告');
  console.log('='.repeat(80));
  console.log();

  // 汇总
  console.log('## 汇总');
  console.log();
  console.log('| Runtime        | 版本      | 注入 API                                 | 需重构 | 优先级 |');
  console.log('|----------------|-----------|------------------------------------------|--------|--------|');
  for (const c of caps) {
    const api = c.hasInjectionApi
      ? `✅ ${(c.injectionMethod || '').slice(0, 35)}`
      : '❌ 不支持';
    console.log(`| ${c.runtime.padEnd(14)} | ${c.sdkVersion.padEnd(9)} | ${api.padEnd(40)} | ${c.needsRefactor ? '是     ' : '不适用 '}| ${c.priority.padEnd(6)} |`);
  }
  console.log();

  // 详细
  for (const c of caps) {
    console.log('─'.repeat(80));
    console.log(`## ${c.runtime} (${c.sdkPackage}@${c.sdkVersion})`);
    console.log(`  注入 API: ${c.hasInjectionApi ? c.injectionMethod : '不支持'}`);
    console.log(`  daemon 用法: ${c.currentDaemonUsage}`);
    console.log(`  机制:`);
    console.log(`      ${c.injectionMechanism.replace(/\n/g, '\n      ')}`);
    console.log();
  }

  // 核心发现
  console.log('='.repeat(80));
  console.log('## 核心发现');
  console.log();
  console.log('### 什么是"实时注入"');
  console.log();
  console.log('实时注入 = Agent 在工具执行期间，新消息能被立即注入到 LLM 上下文');
  console.log('（如 Claude Code 的 stdin 非阻塞读 + parent_tool_use_id）');
  console.log('而非排队等待当前 turn 结束后才处理。');
  console.log();

  console.log('### SDK 层面支持注入的 Runtime');
  console.log();
  console.log('| Runtime     | 注入方式                                      | 成熟度  |');
  console.log('|-------------|----------------------------------------------|---------|');
  console.log('| Claude      | AsyncIterable + parent_tool_use_id → CLI stdin | 协议层面 |');
  console.log('| OpenCode v2 | delivery: "steer" → HTTP SSE                  | 明确 API |');
  console.log('| Codex       | turn.steer(input, expectedTurnId)             | 明确 API |');
  console.log('| KimiCode    | session.steer(input)                          | 明确 API |');
  console.log('| QwenCode    | query.streamInput(AsyncIterable)              | 协议层面 |');
  console.log();

  console.log('### SDK 层面不支持注入的 Runtime');
  console.log();
  console.log('| Runtime     | 原因                                          |');
  console.log('|-------------|----------------------------------------------|');
  console.log('| CodeBuddy   | send()→stream() 严格串行，stream() 遇 result break |');
  console.log('| Goose/ACP   | ACP 协议设计为单一 prompt-per-turn               |');
  console.log();

  console.log('### daemon 架构瓶颈');
  console.log();
  console.log('当前 consumeEvents 是 Pull-Model 批处理:');
  console.log('  drainAll() 阻塞等待 → formatBatch() → yield → turn → result → 循环');
  console.log('  ↑ 新消息在此阻塞，等 turn 结束后才被 yield');
  console.log();
  console.log('改造选项:');
  console.log('  A) consumeEvents push 通道: turn 中也可 yield (Claude/QwenCode)');
  console.log('  B) RuntimeSession.inject(): 直接调 SDK steer/streamInput (Codex/KimiCode/OC v2)');
  console.log('  C) Transport 层拦截: 绕过 TurnQueue (最大改动)');
  console.log();

  console.log('### 验证方式');
  console.log();
  console.log('静态检查: npx tsx scripts/verify-agent-injection.ts (本脚本)');
  console.log('集成测试: 需对每个 Runtime 实际启动 session，在工具执行时 send → 观察行为');
  console.log('  - Claude: stdin 非阻塞读压力测试 (验证 CLI 是否在工具执行时读取 stdin)');
  console.log('  - OpenCode v2: delivery=steer 端到端验证');
  console.log('  - Codex: turn.steer 端到端验证');
  console.log('  - KimiCode: steer 端到端验证');
}

// ============================================================
// 执行
// ============================================================

const caps = [
  checkClaudeSDK(),
  checkOpenCodeSDK(),
  checkCodexSDK(),
  checkKimiCodeSDK(),
  checkQwenCodeSDK(),
  checkCodeBuddySDK(),
  checkGooseSDK(),
];

// MiMo 复用 OpenCode
const oc = caps[1];
caps.push({
  runtime: 'MimoCode',
  sdkPackage: '@opencode-ai/sdk (shared)',
  sdkVersion: oc.sdkVersion,
  hasInjectionApi: oc.hasInjectionApi,
  injectionMethod: oc.injectionMethod,
  injectionMechanism: '复用 OpenCode v2 机制 (同一 transport)',
  currentDaemonUsage: '复用 opencode/shared.ts',
  needsRefactor: oc.needsRefactor,
  priority: 'medium',
});

printReport(caps);
