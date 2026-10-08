#!/usr/bin/env python3
"""把 provision.yaml 展开成模块可用的 shell 环境变量。

只输出脚本认识的键；配置里多写的键会被忽略，便于向后兼容。
"""

from __future__ import annotations

import argparse
import shlex
import sys
from pathlib import Path

import yaml

DEFAULTS = {
    "hostname": "",
    "admin_user": "",
    "timezone": "Asia/Shanghai",
    "ssh_authorized_keys": [],
    "system": {
        "apt_upgrade": True,
        "hwe_kernel": True,
        "release_upgrades_prompt": "never",
    },
    "storage": {"btrfs_home": True, "btrbk_daily": True},
    "services": {"docker": True, "libvirt": True, "multipass": True},
    "paths": {
        "docker_data": "/home/ubuntu/docker-data",
        "containerd_data": "/home/ubuntu/containerd-data",
        "libvirt_images": "/home/ubuntu/libvirt-images",
        "multipass_images": "/home/ubuntu/multipass-images",
    },
    "remote": {"tailscale": "install-only", "mihomo": "install-only"},
    "toolchain": {
        "node": "24.21.0",
        "mise": ["go@1.25.7", "python@3.12.13", "bun@1.3.10"],
        "runtimes": [
            "deepseekharness", "pi", "claude", "codex", "codebuddy",
            "opencode", "goose", "kimicode", "mimocode", "qwencode",
        ],
        "ccusage": True,
        "uv_tools": [
            "git-filter-repo", "mitmproxy", "mycli", "pgcli",
            "pre-commit", "tavily-cli", "tccli",
        ],
        "android_flutter": False,
        "shell": True,
    },
    "enterprise": {
        "enabled": False,
        "package_dir": "",
        "deployment": "default",
        "port": 9630,
        "public_url": "",
        "admin_password_file": "",
        "admin_email": "",
        "admin_display_name": "\u8d85\u7ea7\u7ba1\u7406\u5458",
        "provider": {
            "name": "\u5b98\u65b9 DeepSeek",
            "anthropic_url": "https://api.deepseek.com/anthropic",
            "openai_url": "https://api.deepseek.com/v1",
            "api_key_env": "BEECODEAI_LLM_API_KEY",
        },
        "agent": {
            "name": "\u7a0b\u5e8f\u5458",
            "runtime": "deepseekharness",
            "model": "deepseek-v4-flash",
            "model_api": "anthropic.messages",
        },
    },
    "network": {"proxy": ""},
}

SECTIONS = {
    "system": "SYSTEM",
    "storage": "STORAGE",
    "services": "SERVICES",
    "paths": "PATHS",
    "remote": "REMOTE",
    "toolchain": "TOOLCHAIN",
    "enterprise": "ENTERPRISE",
    "network": "NETWORK",
}


def deep_merge(base, override):
    out = dict(base)
    for key, value in (override or {}).items():
        if isinstance(value, dict) and isinstance(out.get(key), dict):
            out[key] = deep_merge(out[key], value)
        else:
            out[key] = value
    return out


def to_text(value):
    if isinstance(value, bool):
        return "1" if value else "0"
    if isinstance(value, (list, tuple)):
        return " ".join(str(item) for item in value)
    if value is None:
        return ""
    return str(value)


def flatten_node(prefix, value, env):
    if isinstance(value, dict):
        for key, item in value.items():
            flatten_node(f"{prefix}_{key.upper()}", item, env)
    else:
        env[prefix] = to_text(value)


def flatten(merged):
    env = {
        "PROVISION_HOSTNAME": to_text(merged.get("hostname", "")),
        "PROVISION_ADMIN_USER": to_text(merged.get("admin_user", "")),
        "PROVISION_TIMEZONE": to_text(merged.get("timezone", "")),
        "PROVISION_SSH_AUTHORIZED_KEYS": to_text(merged.get("ssh_authorized_keys", [])),
    }
    for section, prefix in SECTIONS.items():
        data = merged.get(section) or {}
        if not isinstance(data, dict):
            continue
        for key, value in data.items():
            flatten_node(f"PROVISION_{prefix}_{key.upper()}", value, env)
    return env


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--config", required=True)
    parser.add_argument("--emit-env", action="store_true")
    parser.add_argument("--get")
    args = parser.parse_args()
    path = Path(args.config)
    if not path.is_file():
        raise SystemExit(f"config not found: {path}")
    with path.open(encoding="utf-8") as handle:
        user = yaml.safe_load(handle) or {}
    if not isinstance(user, dict):
        raise SystemExit("config must be a YAML mapping")
    env = flatten(deep_merge(DEFAULTS, user))
    if args.get:
        print(env.get(args.get, ""))
        return
    for key in sorted(env):
        print(f"export {key}={shlex.quote(env[key])}")


if __name__ == "__main__":
    sys.exit(main() or 0)
