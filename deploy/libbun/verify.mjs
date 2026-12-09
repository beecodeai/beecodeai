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
//
// --host <libbunhost.so> 额外校验 ART 宿主库：native 方法名与 Java 侧必须逐个对上
// （写错一个字母就是运行期 UnsatisfiedLinkError），以及同样的 16KB 对齐与 bionic 依赖。
import { createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

// 带值的开关要先取走它们后面的值，剩下的位置参数才是目标文件——否则 --host 的路径会被当成 .so。
const argv = process.argv.slice(2);
const valueFlags = new Set(["--expect-sha256", "--host"]);
const positional = [];
let expectSha;
let hostLib;
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (valueFlags.has(arg)) {
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) {
      console.error(`${arg} 需要一个值`);
      process.exit(2);
    }
    if (arg === "--expect-sha256") expectSha = value;
    else hostLib = value;
    i += 1;
    continue;
  }
  if (arg.startsWith("--")) {
    console.error("未知参数: " + arg);
    process.exit(2);
  }
  positional.push(arg);
}
const file = positional[0];
if (!file) {
  console.error("用法: node deploy/libbun/verify.mjs <libbun.so> [--expect-sha256 <hex>] [--host <libbunhost.so>]");
  process.exit(2);
}
for (const path of [file, hostLib]) {
  if (path && !existsSync(path)) {
    console.error("找不到 " + path);
    process.exit(2);
  }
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
function readelfOut(flags, target = file) {
  return execFileSync(readelf, [flags, target], { encoding: "utf8" });
}

/**
 * 已定义的全局函数名集合。
 *
 * 不能拿 "name@@" 匹配：readelf 只给带版本符号加 @ 后缀，Rust cdylib 导出的 JNI 入口
 * 是未版本化的，按 @@ 匹配会把真实导出误判成缺失。
 */
function definedFunctions(symbols) {
  const names = new Set();
  for (const line of symbols.split("\n")) {
    const match = line.match(/^\s*\d+:\s+[0-9a-fA-F]+\s+\d+\s+FUNC\s+GLOBAL\s+DEFAULT\s+\d+\s+(\S+)/);
    if (match) names.add(match[1].split("@")[0]);
  }
  return names;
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

const symbols = definedFunctions(readelfOut("--dyn-syms"));
for (const name of ["bun_embed_run", "bun_embed_request_exit", "bun_embed_version"]) {
  check("导出 " + name, symbols.has(name));
}
check("不导出 main", !symbols.has("main"));

const program = readelfOut("-lW");
const aligns = [...program.matchAll(/^\s*LOAD\s+.*?0x([0-9a-f]+)\s*$/gm)].map((m) => parseInt(m[1], 16));
check("全部 PT_LOAD 16KB 对齐", aligns.length > 0 && aligns.every((a) => a >= 0x4000), aligns.map((a) => "0x" + a.toString(16)).join(","));

// ART 宿主库：Java 侧 BunHost 声明的 5 个 native 方法必须都能在这里解析到。
if (hostLib) {
  const nativeMethods = [
    "Java_com_beecodeai_app_server_BunHost_nativeStart",
    "Java_com_beecodeai_app_server_BunHost_nativeStatus",
    "Java_com_beecodeai_app_server_BunHost_nativeLastError",
    "Java_com_beecodeai_app_server_BunHost_nativeStop",
    "Java_com_beecodeai_app_server_BunHost_nativeForceExit",
  ];
  const hostDynamic = readelfOut("-dW", hostLib);
  const hostNeeded = [...hostDynamic.matchAll(/\(NEEDED\)\s+Shared library: \[([^\]]+)\]/g)].map((m) => m[1]);
  check("宿主 NEEDED 只有 bionic 三库", hostNeeded.length > 0 && hostNeeded.every((n) => allowed.has(n)), hostNeeded.join(","));
  check("宿主无 TEXTREL", !/TEXTREL/.test(hostDynamic));

  const hostSymbols = definedFunctions(readelfOut("--dyn-syms", hostLib));
  for (const name of nativeMethods) {
    check("宿主导出 " + name, hostSymbols.has(name));
  }
  check("宿主不导出 main", !hostSymbols.has("main"));

  const hostProgram = readelfOut("-lW", hostLib);
  const hostAligns = [...hostProgram.matchAll(/^\s*LOAD\s+.*?0x([0-9a-f]+)\s*$/gm)].map((m) => parseInt(m[1], 16));
  check("宿主全部 PT_LOAD 16KB 对齐", hostAligns.length > 0 && hostAligns.every((a) => a >= 0x4000), hostAligns.map((a) => "0x" + a.toString(16)).join(","));
}

if (failures.length) {
  console.error("\n" + failures.length + " 项未通过");
  process.exit(1);
}
console.log(hostLib ? "\nlibbun.so 与 libbunhost.so 校验通过" : "\nlibbun.so 校验通过");
