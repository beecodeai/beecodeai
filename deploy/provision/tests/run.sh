#!/usr/bin/env bash
set -Eeuo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
fail=0

if command -v shellcheck >/dev/null 2>&1; then
  while IFS= read -r file; do
    if ! shellcheck -x -P "$ROOT" "$file"; then
      echo "shellcheck failed: $file"
      fail=1
    fi
  done < <(find "$ROOT" -name '*.sh' -not -path '*/node_modules/*' | sort)
else
  echo "shellcheck 未安装，跳过"
fi

if command -v python3 >/dev/null 2>&1; then
  if ! python3 "$ROOT/lib/config.py" --config "$ROOT/provision.example.yaml" --emit-env >/dev/null; then
    echo "config.py 解析示例配置失败"
    fail=1
  fi
  api_key_env="$(python3 "$ROOT/lib/config.py" --config "$ROOT/provision.example.yaml" --get PROVISION_ENTERPRISE_PROVIDER_API_KEY_ENV)"
  if [[ "$api_key_env" != "BEECODEAI_LLM_API_KEY" ]]; then
    echo "config.py 嵌套 section 展开失败: PROVISION_ENTERPRISE_PROVIDER_API_KEY_ENV=[$api_key_env]"
    fail=1
  fi
  for script in "$ROOT/lib/config.py" "$ROOT/lib/enterprise_preset.py"; do
    if ! python3 -m py_compile "$script"; then
      echo "py_compile failed: $script"
      fail=1
    fi
  done

  # autoinstall 配置：YAML 可解析、early-command 可编译、口令为占位、storage 有 disk0
  if ! python3 - "$ROOT/autoinstall/user-data" <<'PY'
import re
import sys

import yaml

root = yaml.safe_load(open(sys.argv[1], encoding="utf-8"))["autoinstall"]
assert root["identity"]["password"] == "__PASSWORD_HASH__", "口令必须是占位符"
match = re.search(r"<<'PY'\n(.*?)\nPY", "\n".join(root["early-commands"]), re.S)
assert match, "early-commands 缺少内联 python"
compile(match.group(1), "<early-command>", "exec")
assert any(a.get("id") == "disk0" for a in root["storage"]["config"]), "storage 缺少 disk0"
assert root["ssh"]["install-server"] is False, "ssh.install-server 必须为 false（改从备份卷离线装）"
late = "\n".join(root.get("late-commands") or [])
assert "beecodeai-backup" in late, "late-commands 未挂载备份卷"
assert "openssh-server" in late, "late-commands 未离线安装 openssh-server"
assert "curtin in-target" in late, "late-commands 必须在目标根执行（curtin in-target）"
assert "set -eux" in late, "late-commands 未 fail loud（set -eux）"
assert "bcai-offline-repo" in late, "late-commands 未用 ③ 本地 apt 仓库"
assert root.get("apt", {}).get("fallback") == "offline-install", "apt.fallback 未显式 offline-install"
by_id = {a.get("id"): a for a in root["storage"]["config"]}
assert by_id["root"]["size"] == "150G", "root 占位应为 150G（GiB），early-command 会改写"
assert by_id["swap"]["size"] == "4G", "swap 占位应为 4G（GiB），early-command 会改写"
src = match.group(1)
assert "MIN_HOME_GIB = 16" in src, "early-command 缺少 /home 下限"
assert "BIG_DISK_GIB = 400" in src, "early-command 阈值应为 400 GiB"
assert "MemTotal" in src, "early-command 未读 MemTotal 定 swap"
assert "// 1024 // 1024" in src and "// 2" in src, "early-command 未按内存一半算 swap"
assert re.search(r"root_gib = 150 if .* else 100", src), "early-command 未按盘大小自适应 root"
assert "目标盘太小" in src, "early-command 未做小盘容量 fail-loud 检查"
assert "swap_found" in src and "root_found" in src, "early-command 未断言命中 swap/root"
assert "GB" not in src.replace("GiB", ""), "early-command 不应出现 GB（非 GiB）单位"
PY
  then
    echo "autoinstall/user-data 校验失败"
    fail=1
  fi
  [[ -f "$ROOT/autoinstall/meta-data" ]] || { echo "缺少 autoinstall/meta-data"; fail=1; }

  # 示例配置的 hostname 必须是 auto 或空，否则会覆盖安装期唯一名
  example_hostname="$(python3 "$ROOT/lib/config.py" --config "$ROOT/provision.example.yaml" --get PROVISION_HOSTNAME)"
  case "$example_hostname" in
    auto|"") : ;;
    *) echo "provision.example.yaml 的 hostname 必须是 auto 或空，当前: [$example_hostname]"; fail=1 ;;
  esac
fi

if [[ ! -x "$ROOT/make-usb.sh" ]]; then
  echo "make-usb.sh 不存在或不可执行"
  fail=1
fi

# make-usb.sh 必须提供 v7 三分区参数
if [[ -x "$ROOT/make-usb.sh" ]]; then
  make_usb_help="$(bash "$ROOT/make-usb.sh" --help 2>&1 || true)"
  for opt in --iso-slot --backup-label --wipe --package --offline-packages; do
    case "$make_usb_help" in
      *"$opt"*) : ;;
      *) echo "make-usb.sh --help 缺少 $opt"; fail=1 ;;
    esac
  done
  grep -q "offline-packages 必填" "$ROOT/make-usb.sh" || { echo "make-usb.sh 未强制 --offline-packages"; fail=1; }
  grep -q "目录里没有 .deb" "$ROOT/make-usb.sh" || { echo "make-usb.sh 未在写盘前校验 deb 非空"; fail=1; }
  grep -q "genisoimage" "$ROOT/make-usb.sh" || { echo "make-usb.sh 未用 genisoimage 构建 CIDATA"; fail=1; }
  grep -q "volid" "$ROOT/make-usb.sh" || { echo "make-usb.sh 未设置 CIDATA 卷标"; fail=1; }
fi

# 备份组件必须按卷标（by-label）识别，不再用已废弃的 USB_BY_UUID
backup_root="$(cd "$ROOT/../enterprise/backup" && pwd)"
if grep -RqI "USB_BY_UUID" --include=*.py --include=*.example "$backup_root"; then
  echo "备份组件仍在引用已废弃的 BEECODEAI_BACKUP_USB_BY_UUID"
  fail=1
fi
if ! grep -q "by-label/beecodeai-backup" "$backup_root/config/backup.env.example"; then
  echo "backup.env.example 未使用 by-label/beecodeai-backup"
  fail=1
fi

if [[ "$fail" -ne 0 ]]; then
  echo "FAILED"
  exit 1
fi
echo "OK"
