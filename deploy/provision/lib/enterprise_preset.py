#!/usr/bin/env python3
"""企业版交付预置：管理员 / Computer / Daemon / Provider / Agent。

幂等：已存在的对象不重复创建；Server 已初始化时用配置的管理员登录。
密码与 API Key 只从环境变量读取，不进入 argv 或日志。
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request


def rpc(base, method, payload, token=None):
    data = json.dumps(payload).encode("utf-8")
    request = urllib.request.Request(
        f"{base}/api/{method}",
        data=data,
        method="POST",
        headers={"content-type": "application/json"},
    )
    if token:
        request.add_header("authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(request, timeout=60) as response:
            raw = response.read().decode("utf-8")
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as error:
        body = error.read().decode("utf-8", "replace")
        raise RuntimeError(f"{method} HTTP {error.code}: {body}") from error


def wait_health(base, timeout=180):
    deadline = time.time() + timeout
    last = None
    while time.time() < deadline:
        try:
            last = rpc(base, "server/health", {})
            if last.get("ready"):
                return last
        except Exception as error:  # noqa: BLE001
            last = {"error": str(error)}
        time.sleep(2)
    raise SystemExit(f"Server 未就绪: {last}")


def login_or_bootstrap(base, args, password, bootstrap):
    health = rpc(base, "server/health", {})
    if health.get("initialized"):
        try:
            return rpc(base, "auth/login", {"email": args.admin_email, "password": password})["token"]
        except RuntimeError as error:
            print(f"[preset] 警告：Server 已初始化，但管理员登录失败，跳过 API 预置: {error}")
            return None
    return rpc(base, "auth/bootstrap", {
        "bootstrapCode": bootstrap,
        "email": args.admin_email,
        "displayName": args.admin_name,
        "password": password,
    })["token"]


def ensure_computer(base, token, name):
    for item in rpc(base, "computer/list", {}, token).get("items", []):
        if item.get("name") == name and not item.get("deletedAt"):
            print(f"[preset] Computer 已存在: {item['id']} {name}")
            return item["id"]
    computer_id = rpc(base, "computer/create", {"name": name}, token)["computerId"]
    print(f"[preset] 创建 Computer: {computer_id} {name}")
    return computer_id


def ensure_daemon(base, token, computer_id):
    info = rpc(base, "computer/get", {"id": computer_id}, token)
    if info.get("reachability") == "online":
        print("[preset] Daemon 已在线")
        return
    config = rpc(base, "computer/installConfig", {"id": computer_id}, token)
    command = (config.get("installCommand") or {}).get("posix")
    if not command:
        raise SystemExit("installConfig 未返回 posix 安装命令")
    print("[preset] 安装并注册 Daemon")
    subprocess.run(["bash", "-c", command], check=True)
    deadline = time.time() + 120
    while time.time() < deadline:
        info = rpc(base, "computer/get", {"id": computer_id}, token)
        if info.get("reachability") == "online":
            print("[preset] Daemon 在线")
            return
        time.sleep(3)
    raise SystemExit("Daemon 安装后未在 120s 内上线")


def ensure_provider(base, token, args):
    for item in rpc(base, "modelProvider/list", {}, token).get("items", []):
        if item.get("name") == args.provider_name:
            print(f"[preset] Provider 已存在: {item['id']} {args.provider_name}")
            return item["id"]
    api_key = os.environ.get(args.api_key_env, "")
    if not api_key:
        raise SystemExit(f"环境变量 {args.api_key_env} 为空，无法创建模型供应商")
    payload = {
        "name": args.provider_name,
        "apiKey": api_key,
        "models": [{"id": args.agent_model}],
    }
    if args.anthropic_url:
        payload["anthropicUrl"] = args.anthropic_url
    if args.openai_url:
        payload["openaiUrl"] = args.openai_url
    created = rpc(base, "modelProvider/create", payload, token)
    print(f"[preset] 创建 Provider: {created['id']} {args.provider_name}")
    return created["id"]


def ensure_agent(base, token, args, computer_id, provider_id):
    for item in rpc(base, "agent/list", {}, token).get("items", []):
        if item.get("name") == args.agent_name:
            print(f"[preset] Agent 已存在: {item['id']} {args.agent_name}")
            return item["id"]
    payload = {
        "name": args.agent_name,
        "computerId": computer_id,
        "runtimeType": args.agent_runtime,
        "providerId": provider_id,
        "modelId": args.agent_model,
        "modelApi": args.agent_model_api,
    }
    created = rpc(base, "agent/create", payload, token)
    print(f"[preset] 创建 Agent: {created['id']} {args.agent_name}")
    return created["id"]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True)
    parser.add_argument("--admin-email", required=True)
    parser.add_argument("--admin-name", required=True)
    parser.add_argument("--computer-name", required=True)
    parser.add_argument("--provider-name", required=True)
    parser.add_argument("--anthropic-url", default="")
    parser.add_argument("--openai-url", default="")
    parser.add_argument("--api-key-env", required=True)
    parser.add_argument("--agent-name", required=True)
    parser.add_argument("--agent-runtime", required=True)
    parser.add_argument("--agent-model", required=True)
    parser.add_argument("--agent-model-api", required=True)
    args = parser.parse_args()

    password = os.environ.get("PROVISION_ADMIN_PW", "")
    if not password:
        raise SystemExit("缺少 PROVISION_ADMIN_PW")
    bootstrap = os.environ.get("PROVISION_BOOTSTRAP_CODE", "")
    if not bootstrap:
        raise SystemExit("缺少 PROVISION_BOOTSTRAP_CODE")

    wait_health(args.base)
    token = login_or_bootstrap(args.base, args, password, bootstrap)
    if token is None:
        print("[preset] 跳过 Computer/Daemon/Provider/Agent 预置（可用正确管理员密码重跑）")
        return
    computer_id = ensure_computer(args.base, token, args.computer_name)
    ensure_daemon(args.base, token, computer_id)
    provider_id = ensure_provider(args.base, token, args)
    ensure_agent(args.base, token, args, computer_id, provider_id)
    print("[preset] 完成")


if __name__ == "__main__":
    sys.exit(main())
