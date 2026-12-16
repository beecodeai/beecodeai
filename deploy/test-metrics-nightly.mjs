// 夜间专属阶段：浏览器 e2e、真实模型验收与「有文件没入口」的测试组（45763 盘点）。
//
// 这些阶段排在所有模块 `check` 之后（plan = 模块阶段 + 夜间阶段）；阶段内部顺序有意义：
// webapp:e2e 先构建 dist，后面的 st9 helper 测试读同一份 dist。
// 刻意不进各模块的 `check`：本地 `npm run check` 要保持快，PR 门禁 3 分钟预算也不能吃这块。
//
// 阶段描述支持两个字段（只在夜间阶段用）：
// - reportOnly：失败不进 failedPhases，报告标 `report-only`（真实模型验收依赖外部 provider）；
// - requiredFiles：文件缺失就不执行，记 `skipped` 并写明原因（缺验收密钥文件时）。
import fs from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

export const ACCEPTANCE_ENV_FILE =
  process.env.BEECODEAI_ACCEPTANCE_ENV_FILE ??
  path.join(homedir(), '.beecodeai-ci', 'acceptance.env')

export const NIGHTLY_PHASES = [
  { module: 'webapp', name: 'e2e', command: 'npm run test:e2e', cwd: 'webapp' },
  {
    module: 'webapp',
    name: 'e2e-unit',
    command:
      'node --test tests/e2e/process-tree.test.mjs tests/e2e/system-boundaries.test.mjs tests/e2e/run-real-environment-e2e.test.mjs scripts/appium-ios/*.test.mjs scripts/playwright-android/st9-real-device-ui.test.mjs',
    cwd: 'webapp',
  },
  {
    module: 'webapp',
    name: 'acceptance-concurrent',
    command: 'npm run test:acceptance:local:concurrent',
    cwd: 'webapp',
  },
  {
    module: 'webapp',
    name: 'acceptance-env',
    command: 'npm run acceptance:webapp-e2e -- --acceptance-env-file=' + ACCEPTANCE_ENV_FILE,
    cwd: 'webapp',
    reportOnly: true,
    requiredFiles: [ACCEPTANCE_ENV_FILE],
  },
  {
    module: 'daemon',
    name: 'desktop-format',
    command: 'npm run format:check',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'desktop-node',
    command: 'node --test scripts/build-windows.test.mjs scripts/rust-targets.test.mjs',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-protocol',
    command: 'cargo test --manifest-path protocol/Cargo.toml',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-desktop',
    command: 'cargo test --manifest-path src-tauri/Cargo.toml --no-default-features',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-gui',
    command: 'cargo test --manifest-path src-tauri/Cargo.toml --features gui --locked',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-windows',
    command: 'node scripts/test-rust.mjs windows',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'rust-compile-windows',
    command: 'node scripts/test-rust.mjs compile-windows',
    cwd: 'daemon/desktop',
  },
  {
    module: 'daemon',
    name: 'verify-dsh-prompt-accept',
    command: 'bun scripts/verify-dsh-prompt-accept.ts',
    cwd: 'daemon',
  },
  // 环境依赖验证器：前置是 CI 主机已有的文件系统 / 多进程 / Worker 启动链路。
  // 失败必须红：这些入口长期没人跑，坏过（btrfs 清理脚本的符号链接断言停在旧契约）。
  {
    module: 'daemon',
    name: 'verify-task-storage-ext4',
    // 容量场景会把这块盘填到 block 阈值以下，所以用一次性 loopback 镜像，不在共享的 / 上填：
    // CI 主机上 / 是 ext4，但填到 95% 要占掉几十 GB，还会和同机其它任务抢空间（2026-12-16 夜间假红）。
    // mkfs 用绝对路径：runner 是 systemd 服务，PATH 里没有 /usr/sbin，写裸命令会 127。
    // -m 0 去掉默认 5% 保留块（只给 root）：验证器以普通用户填盘，否则填不到阈值就先撞 ENOSPC。
    command: [
      'img=$(mktemp /tmp/beecodeai-ext4-verify-XXXXXX.img)',
      'dir=$(mktemp -d /tmp/beecodeai-ext4-verify-XXXXXX)',
      'cleanup() { status=$?; if mountpoint -q "$dir"; then sudo umount "$dir" && rm -rf "$dir"; else rm -rf "$dir"; fi; rm -f "$img"; exit $status; }',
      'trap cleanup EXIT',
      'set -e',
      'truncate -s 512M "$img"',
      '/usr/sbin/mkfs.ext4 -q -F -m 0 "$img"',
      'sudo mount -o loop "$img" "$dir"',
      'sudo chown "$(id -u):$(id -g)" "$dir"',
      'BEECODEAI_DIR="$dir" bun scripts/verify-task-storage-ext4.ts',
    ].join('\n'),
    cwd: 'daemon',
  },
  {
    module: 'daemon',
    name: 'verify-task-cleanup-btrfs',
    // btrfs 用 $HOME（CI 主机上 /home 是带 user_subvol_rm_allowed 的 btrfs）。
    // 失败中断可能留下子卷，所以每次用新目录，不覆盖历史现场。
    command:
      'mkdir -p "$HOME/.cache" && dir=$(mktemp -d "$HOME/.cache/beecodeai-btrfs-verify-XXXXXX") && BEECODEAI_DIR="$dir" bun scripts/verify-task-cleanup-btrfs.ts && rm -rf "$dir"',
    cwd: 'daemon',
  },
  {
    module: 'daemon',
    name: 'verify-message-store-multiprocess',
    command: 'bun scripts/verify-message-store-multiprocess.ts',
    cwd: 'daemon',
  },
  {
    module: 'daemon',
    name: 'verify-runtime-worker-bootstrap',
    command: 'bun scripts/verify-runtime-worker-bootstrap.ts',
    cwd: 'daemon',
  },
]

/** 阶段声明但当前缺失的文件（给 skipped 原因用）。 */
export function missingRequiredFiles(phase) {
  return (phase.requiredFiles ?? []).filter((file) => !fs.existsSync(file))
}
