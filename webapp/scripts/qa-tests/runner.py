#!/usr/bin/env python3
"""
测试运行器 - 支持运行单个或多个测试套件
"""

import sys
import argparse
from typing import List, Optional

from .core.reporter import TestReporter
from .core.suites import (
    AppLaunchSuite,
    SetupPageSuite,
    ConnectionSuite,
    ChatSuite,
    MyPageSuite,
    NavigationSuite,
    LogcatSuite
)


# 所有可用的测试套件
ALL_SUITES = {
    "app-launch": AppLaunchSuite,
    "setup-page": SetupPageSuite,
    "connection": ConnectionSuite,
    "chat": ChatSuite,
    "my-page": MyPageSuite,
    "navigation": NavigationSuite,
    "logcat": LogcatSuite,
}

# 默认测试顺序
DEFAULT_ORDER = [
    "app-launch",
    "setup-page",
    "connection",
    "chat",
    "my-page",
    "navigation",
    "logcat",
]


def run_suites(
    device_serial: str,
    suite_names: Optional[List[str]] = None,
    daemon_host: str = "localhost",
    daemon_port: int = 9687
) -> TestReporter:
    """运行指定的测试套件"""

    if suite_names is None:
        suite_names = DEFAULT_ORDER

    reporter = TestReporter()

    print("=" * 60)
    print("beecodeai QA 自动化测试")
    print("=" * 60)
    print(f"设备: {device_serial}")
    print(f"测试套件: {', '.join(suite_names)}")
    print("=" * 60)

    for name in suite_names:
        if name not in ALL_SUITES:
            print(f"\n警告: 未知的测试套件 '{name}'，跳过")
            continue

        print(f"\n{'=' * 60}")
        print(f"运行测试套件: {name}")
        print("=" * 60)

        # 创建测试套件实例
        suite_class = ALL_SUITES[name]

        # 特殊处理需要参数的套件
        if name == "connection":
            suite = suite_class(device_serial, daemon_host, daemon_port)
        else:
            suite = suite_class(device_serial)

        # 运行测试
        try:
            test_suite = suite.run()
            reporter.add_suite(test_suite)
        except Exception as e:
            print(f"  测试套件执行异常: {e}")

    # 生成报告
    reporter.print_summary()
    md_file, json_file = reporter.save()

    print(f"\n详细报告:")
    print(f"  Markdown: {md_file}")
    print(f"  JSON: {json_file}")

    return reporter


def list_suites():
    """列出所有可用的测试套件"""
    print("可用的测试套件:")
    print("-" * 40)
    for name, cls in ALL_SUITES.items():
        doc = cls.__doc__ or "无描述"
        print(f"  {name:20s} - {doc.strip()}")
    print("-" * 40)
    print(f"默认顺序: {', '.join(DEFAULT_ORDER)}")


def main():
    parser = argparse.ArgumentParser(
        description="beecodeai QA 自动化测试运行器",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
示例:
  # 运行所有测试（设备 serial 从环境变量 QA_DEVICE_SERIAL_1 读取或 --device 指定）
  python -m scripts.qa-tests.runner --device $QA_DEVICE_SERIAL_1

  # 运行指定测试套件
  python -m scripts.qa-tests.runner --device $QA_DEVICE_SERIAL_1 --suites app-launch setup-page chat

  # 列出所有可用测试套件
  python -m scripts.qa-tests.runner --list

  # 指定 daemon 地址
  python -m scripts.qa-tests.runner --device $QA_DEVICE_SERIAL_1 --daemon-host $QA_LAN_IP --daemon-port $QA_DAEMON_PORT
        """
    )

    parser.add_argument("--device", "-d", help="设备 serial")
    parser.add_argument("--suites", "-s", nargs="+", help="要运行的测试套件名称")
    parser.add_argument("--list", "-l", action="store_true", help="列出所有可用的测试套件")
    parser.add_argument("--daemon-host", default="localhost", help="daemon 主机 (默认: localhost)")
    parser.add_argument("--daemon-port", type=int, default=9587, help="daemon 端口 (默认: 9587)")

    args = parser.parse_args()

    if args.list:
        list_suites()
        return

    if not args.device:
        parser.error("请指定设备 serial (--device)")

    # 运行测试
    reporter = run_suites(
        device_serial=args.device,
        suite_names=args.suites,
        daemon_host=args.daemon_host,
        daemon_port=args.daemon_port
    )

    # 返回退出码
    sys.exit(0 if reporter.total_failed == 0 else 1)


if __name__ == "__main__":
    main()
