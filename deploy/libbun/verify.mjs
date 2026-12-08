#!/usr/bin/env node
// 校验 libbun.so 的可分发性与嵌入 ABI。
//
// 用法: node deploy/libbun/verify.mjs <libbun.so> [--expect-sha256 <hex>]
// 依赖: llvm-readelf（默认取 ANDROID_NDK_ROOT 下的，或 LLVM_READELF / PATH 里的 readelf）
//
// 这些检查对应 APK 安装与加载的硬要求，不是风格检查：
//   - SONAME / NEEDED：只能依赖 bionic 的 libc/libm/libdl，设备上没有别的库；
//   - 16KB 对齐：Android 15+ 设备按 16KB 页加载 .so，PT_LOAD 对齐不足会直接装不上/起不来；
//   - 导出符号：宿主用 C ABI 调 bun_embed_run / request_exit / version，缺一个就不能嵌入；
//   - 不导出 main：可执行文件的 main 不能和宿主的符号撞车；
//   - 无 TEXTREL：文本段带重定位在 Android 上会被 linker 拒绝。
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith("--"));
const expectIndex = args.indexOf("--expect-sha256");
const expectSha = expectIndex >= 0 ? args[expectIndex + 1] : undefined;
if (!file) {
  console.error("用法: node deploy/libbun/verify.mjs <libbun.so> [--expect-sha256 <hex>]");
  process.exit(2);
}
if (!existsSync(file)) {
  console.error("找不到 " + file);
  process.exit(2);
}

function readelfBinary() {
  if (process.env.LLVM_READELF) return process.env.LLVM_READELF;
  if (process.env.ANDROID_NDK_ROOT) {
    const p = process.env.ANDROID_NDK_ROOT + "/toolchains/llvm/prebuilt/linux-x86_64/bin/llvm-readelf";
    if (existsSync(p)) return p;
  }
  return "llvm-readelf";
}
const readelf = readelfBinary();
function readelfOut(flags) {
  return execFileSync(readelf, [flags, file], { encoding: "utf8" });
}

const failures = [];
function check(name, ok, detail) {
  if (ok) console.log("PASS  " + name);
  else {
    console.log("FAIL  " + name + (detail ? "  " + detail : ""));
    failures.push(name);
  }
}

const sha = createHash("sha256").update(readFileSync(file)).digest("hex");
console.log("sha256 " + sha);
if (expectSha) check("sha256 与期望一致", sha === expectSha, expectSha + " != " + sha);

const dynamic = readelfOut("-dW");
check("SONAME = libbun.so", /\(SONAME\)\s+Library soname: \[libbun\.so\]/.test(dynamic));
const needed = [...dynamic.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map((m) => m[1]);
const allowed = new Set(["libc.so", "libm.so", "libdl.so"]);
check("NEEDED 只有 bionic 三库", needed.length > 0 && needed.every((n) => allowed.has(n)), needed.join(","));
check("无 TEXTREL", !/TEXTREL/.test(dynamic));

const symbols = readelfOut("--dyn-syms");
for (const name of ["bun_embed_run", "bun_embed_request_exit", "bun_embed_version"]) {
  check("导出 " + name, new RegExp("\\b" + name + "@@").test(symbols));
}
check("不导出 main", !/\bmain@@/.test(symbols));

const program = readelfOut("-lW");
const aligns = [...program.matchAll(/^\s*LOAD\s+.*?0x([0-9a-f]+)\s*$/gm)].map((m) => parseInt(m[1], 16));
check("全部 PT_LOAD 16KB 对齐", aligns.length > 0 && aligns.every((a) => a >= 0x4000), aligns.map((a) => "0x" + a.toString(16)).join(","));

if (failures.length) {
  console.error("\n" + failures.length + " 项未通过");
  process.exit(1);
}
console.log("\nlibbun.so 校验通过");
