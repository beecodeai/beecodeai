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
  for opt in --iso-slot --backup-label --wipe --package; do
    case "$make_usb_help" in
      *"$opt"*) : ;;
      *) echo "make-usb.sh --help 缺少 $opt"; fail=1 ;;
    esac
  done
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
