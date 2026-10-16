#!/usr/bin/env bash
# 收集装机 U 盘离线 apt 仓库（③ offline/apt）所需的 deb。
#
# 用法: collect-offline-packages.sh <输出目录> [包名 ...]
#   默认包: openssh-client openssh-server openssh-sftp-server（ISO 缺、装机要装）
#
# 在「与目标 ISO 同一 Ubuntu 版本（noble）、能联网」的机器上运行。
# 这些 deb 必须来自与所用 ISO 同一个 noble 源（同版本），才能在 ISO 基础系统的
# libc6/libssl3 等依赖上被 apt 解析；换 ISO 后源版本会变，必须重跑本脚本，
# 再用 --offline-packages 重新制作 U 盘（fresh 与「换 ISO 保留 ③」都会刷新 ③ 的 offline/apt）。
#
# 注意: apt-get download 只下指定包本身，不下依赖闭包。当前 openssh 的依赖都在
# Ubuntu Desktop ISO 的基础系统里，所以够用。若以后加入依赖不在 ISO 基础系统的包，
# 请在干净的同版本 chroot/容器里用
#   apt-get install --download-only -y <包名>
# 并把 /var/cache/apt/archives/*.deb 一并放入输出目录。
set -Eeuo pipefail

OUT="${1:-}"
if [[ -z "$OUT" ]]; then
  echo "用法: $0 <输出目录> [包名 ...]" >&2
  exit 1
fi
shift || true
PKGS=("$@")
if [[ ${#PKGS[@]} -eq 0 ]]; then
  PKGS=(openssh-client openssh-server openssh-sftp-server)
fi

mkdir -p "$OUT"
( cd "$OUT" && apt-get download "${PKGS[@]}" )
echo "已收集 $(find "$OUT" -maxdepth 1 -name '*.deb' | wc -l) 个 deb 到 $OUT"
