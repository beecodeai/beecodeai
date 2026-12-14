---
name: rust-dev
description: 在这台安卓手机上用 Rust 开发和构建程序：装官方 linux-arm64 工具链、按需装 glibc C 工具链，编出能在手机上跑、也能拷到 Linux arm64 服务器的产物。要写 Rust 工具、编 Rust 服务、给手机或服务器出 Rust 制品时使用。
---

# 在这台手机上用 Rust 开发与构建

程序在手机上**怎么跑**（分层、静态/动态差别、DNS 限制）看 `android-runtime` 技能；这里只讲装工具链、选目标、出产物。

## 一、为什么不用 `pkg install rust`

Termux 的 rust 只带 **Android 目标**的 std：

```
$ rustc --print sysroot; ls $(rustc --print sysroot)/lib/rustlib/
aarch64-linux-android  armv7-linux-androideabi  i686-linux-android  x86_64-linux-android
```

编 Linux 程序（手机上原生跑、或拷到服务器）要 `aarch64-unknown-linux-musl` / `-gnu` 的 std；这套包没有，也不是 rustup 管理的，装不了第二个目标。用官方发行包。

## 二、安装工具链（一次，约 140MB 下载 / 660MB 解开）

```sh
M=https://mirrors.tuna.tsinghua.edu.cn/rustup/dist
CH=$(curl -sSL $M/channel-rust-stable.toml)                       # 当前 stable 的版本与日期
VER=$(printf '%s\n' "$CH" | grep -m1 '^version = "1\.' | cut -d'"' -f2 | cut -d' ' -f1)
DATE=$(printf '%s\n' "$CH" | grep -m1 '^date = ' | cut -d'"' -f2)
B=$M/$DATE; R=$HOME/.local/rust; H=aarch64-unknown-linux-gnu
mkdir -p "$R"
for p in rustc-$VER-$H rust-std-$VER-$H rust-std-$VER-aarch64-unknown-linux-musl cargo-$VER-$H; do
  curl -sSL --max-time 600 "$B/$p.tar.xz" | tar xJf - -C "$HOME/.local"
  ( cd "$HOME/.local/$p" && ./install.sh --prefix="$R" --disable-ldconfig ); rm -rf "$HOME/.local/$p"
done
export PATH=$R/bin:$PATH
rustc --version; cargo --version
```

- 官方 `static.rust-lang.org` 在这台机器上只有约 16KB/s，别直连；清华 `rustup` 镜像几十秒（USTC 的 `rust-static` 在部分网络对 `.tar.xz` 返回 403，会得到 `xz: File format not recognized`，别用）。
- **`PATH` 必须含 `$R/bin`**：否则 `cargo` 会捡到 Termux 的 bionic `rustc`，报 `CANNOT LINK EXECUTABLE "rustc": library "librustc_driver-….so" not found`。

## 三、目标怎么选

| 目标 | 需要 | 产物跑在哪 |
|---|---|---|
| `aarch64-unknown-linux-musl`（默认推荐） | 只要工具链，`rust-lld` 自包含 | 静态二进制：手机上原生跑，也可拷到 Linux arm64 服务器 |
| `aarch64-unknown-linux-gnu` | 第四节装的 C 工具链 | 动态 glibc：手机上按兼容层跑 |
| `aarch64-linux-android` | NDK | Android App / 库 |

`musl` **动态**可以跑（运行时带 musl loader + libc）；C++ 的 musl 程序缺 `libstdc++`/`libgcc_s`。

## 四、要编 gnu 目标 / 带 build script 的依赖：按需装 C 工具链

运行时**不内置**编译工具链，装了才生效；装在运行时的 sysroot 里，给开发用。

```sh
CORE=$(cd "$(dirname "$(command -v linux-run)")/.." && pwd)   # 运行时核心前缀
SYS=$CORE/lib/bee-sysroot                            # 兼容层的 /（usr 合并）
M=https://mirrors.ustc.edu.cn/debian
W=${W:-$HOME/.cache/beecodeai/deb-toolchain}; mkdir -p "$W"
[ -f "$W/Packages" ] || { curl -sSL --max-time 300 -o "$W/Packages.gz" \
  "$M/dists/trixie/main/binary-arm64/Packages.gz"; gzip -dc "$W/Packages.gz" > "$W/Packages"; }

for p in gcc-14 gcc-14-aarch64-linux-gnu cpp-14 cpp-14-aarch64-linux-gnu libc6-dev \
         libgcc-14-dev linux-libc-dev binutils binutils-aarch64-linux-gnu binutils-common \
         libbinutils libctf0 libctf-nobfd0 libsframe1 libgmp10 libisl23 libmpc3 libmpfr6 \
         libzstd1 zlib1g libasan8 libgomp1 libitm1 liblsan0 libtsan2 libubsan1 libhwasan0 \
         libatomic1 libcc1-0 libjansson4 libgprofng0 rpcsvc-proto gcc-14-base; do
  f=$(awk -v p="$p" '/^Package: /{n=$2} n==p && /^Filename: /{print $2; exit}' "$W/Packages")
  [ -n "$f" ] || { echo "找不到包：$p" >&2; exit 2; }
  out=$W/$(basename "$f"); [ -f "$out" ] || curl -sSL --max-time 300 -o "$out" "$M/$f"
  rm -rf "$W/x" && mkdir -p "$W/x" && ( cd "$W/x" && ar x "$out" )   # dpkg-deb -x 会在兼容层里跑到 guest，别用
  tar xJf "$W/x/data.tar.xz" -C "$SYS"
done
ln -sf gcc-14 "$SYS/usr/bin/gcc"      # 纯解包没有 gcc（Debian 的 gcc 元包靠 alternatives 建）
```

几个必须知道的点：

- **`gcc` 软链别省**：运行时只在 `sysroot/usr/bin/gcc` 存在时才把它绑成 `/usr/bin/cc`；没有 `gcc`，build script 按名字调 `cc` 会落到 bionic 的 clang，报 `CANNOT LINK EXECUTABLE "cc": library "libclang-cpp.so" not found`。
- **`libzstd1` 别漏**：漏了 `ld` 起不来，报 `/usr/bin/ld: error while loading shared libraries: libzstd.so.1`。
- **解到 `$SYS` 根**（包里的 `./usr/...` 对应 `$SYS/usr/...`），不是解到 `<core>/usr`。
- **工具链在核心运行时里：App 升级会重解运行时，装的东西会丢，升级后要重装。**

实测（33 个包 49MB，解包后 sysroot 从 21MB 到约 220MB）：一个用 `cc` 编 C 的 build script 工程 `cargo build --release --target aarch64-unknown-linux-gnu` **3.9 秒**（含编 `cc` crate 本身），产物是 glibc 动态可执行文件（`/lib/ld-linux-aarch64.so.1`）并且能直接运行。

## 五、构建

单文件：

```sh
R=$HOME/.local/rust; H=aarch64-unknown-linux-gnu
$R/bin/rustc --target aarch64-unknown-linux-musl \
  -C linker=$R/lib/rustlib/$H/bin/rust-lld -C link-self-contained=yes \
  -O main.rs -o hello
```

Cargo 工程：

```sh
R=$HOME/.local/rust
export PATH=$R/bin:$PATH
$R/bin/cargo build --release --target aarch64-unknown-linux-musl
```

链接方式写进 `.cargo/config.toml`（建一次，之后所有工程复用）：

```toml
[target.aarch64-unknown-linux-musl]
linker = "rust-lld"
rustflags = ["-C", "link-self-contained=yes"]
```

**镜像**（官方 crates.io 在这台机器上经常卡住）：

```toml
[source.crates-io]
replace-with = "rsproxy-sparse"

[source.rsproxy-sparse]
registry = "sparse+https://rsproxy.cn/index/"

[net]
git-fetch-with-cli = true
```

## 六、交付

产物单文件，交付时给 `file` 输出 + 实际运行输出，不要只写「构建成功」：

```
$ file hello
hello: ELF 64-bit LSB executable, ARM aarch64, ... statically linked
$ ./hello
rust on android ok
```

## 七、常见错误对照

| 报错 | 真因 | 处理 |
|---|---|---|
| `CANNOT LINK EXECUTABLE "rustc": library "librustc_driver-….so" not found` | `PATH` 里是 Termux 的 bionic `rustc` | `PATH=$R/bin:$PATH` |
| `linker cc not found` / `CANNOT LINK EXECUTABLE "cc": library "libclang-cpp.so" not found` | build script 要宿主机 C 编译器，落到 bionic 的 `cc` | 按第四节装 C 工具链、建 `usr/bin/gcc` 软链 |
| `/usr/bin/ld: error while loading shared libraries: libzstd.so.1` | 装工具链时漏了 `libzstd1` | 补装 `libzstd1` |
| `can't find crate for 'std'` / `target may not be installed` | std 没装到该目标 | 重跑第二节装对应 `rust-std-<目标>` |
| 拉依赖极慢 / 超时 | 官方源与 crates.io 直连 | 用镜像（第二、五节） |
| `Pointer tag ... was truncated` 之类崩溃 | 用 Termux 的 bionic 工具链编的程序在 Android 12+ 上开 JIT | 用本文的官方 glibc 工具链，别用 `pkg install rust` |
