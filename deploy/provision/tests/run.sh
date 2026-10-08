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
fi

if [[ "$fail" -ne 0 ]]; then
  echo "FAILED"
  exit 1
fi
echo "OK"
