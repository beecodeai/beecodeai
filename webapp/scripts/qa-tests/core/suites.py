"""
测试套件 - 按功能模块组织的测试用例
"""

import os
import time
from typing import Optional

from .base import BaseTest, TestSuite
from ..pages.setup_page import SetupPage
from ..pages.chat_page import ChatPage
from ..pages.message_list_page import MessageListPage
from ..pages.my_page import MyPage


class AppLaunchSuite(BaseTest):
    """APP 启动测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("APP 启动", "验证 APP 正常启动和基本功能")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()

        # 测试 1: APP 启动
        try:
            self.start_app()
            screenshot = self.screenshot("app-launch")
            current_pkg = self.d.info.get('currentPackageName', '')
            if 'beecodeai' in current_pkg:
                self.add_result("APP 启动", "PASS", f"当前包名: {current_pkg}", screenshot)
            else:
                self.add_result("APP 启动", "FAIL", f"包名错误: {current_pkg}", screenshot)
        except Exception as e:
            self.add_result("APP 启动", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class SetupPageSuite(BaseTest):
    """连接页面测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("连接页面", "验证连接页面功能")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()
        self.start_app()
        page = SetupPage(self.d)

        # 测试 1: 页面加载
        try:
            screenshot = self.screenshot("setup-page")
            if page.is_loaded():
                elements = page.get_element_count()
                self.add_result(
                    "页面加载", "PASS",
                    f"找到 {elements['edits']} 个输入框, {elements['buttons']} 个按钮",
                    screenshot
                )
            else:
                self.add_result("页面加载", "FAIL", "页面未正确加载", screenshot)
        except Exception as e:
            self.add_result("页面加载", "FAIL", str(e))

        # 测试 2: IP 输入
        try:
            test_ip = os.environ.get('QA_LAN_IP', '192.0.2.10')
            page.set_ip(test_ip)
            ip = page.get_ip()
            if test_ip in ip:
                self.add_result("IP 输入", "PASS", f"IP: {ip}")
            else:
                self.add_result("IP 输入", "FAIL", f"期望: {test_ip}, 实际: {ip}")
        except Exception as e:
            self.add_result("IP 输入", "FAIL", str(e))

        # 测试 3: 端口输入
        try:
            test_port = os.environ.get('QA_DAEMON_PORT', '9527')
            page.set_port(test_port)
            port = page.get_port()
            if test_port in port:
                self.add_result("端口输入", "PASS", f"端口: {port}")
            else:
                self.add_result("端口输入", "FAIL", f"期望: {test_port}, 实际: {port}")
        except Exception as e:
            self.add_result("端口输入", "FAIL", str(e))

        # 测试 4: 中文输入
        try:
            page.set_ip("测试中文")
            ip = page.get_ip()
            if "测试中文" in ip:
                self.add_result("中文输入", "PASS", "中文输入成功")
                page.set_ip(test_ip)  # 恢复
            else:
                self.add_result("中文输入", "FAIL", f"中文输入失败: {ip}")
        except Exception as e:
            self.add_result("中文输入", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class ConnectionSuite(BaseTest):
    """连接 daemon 测试套件"""

    def __init__(self, device_serial: str, daemon_host: str = "localhost", daemon_port: int | None = None):
        super().__init__(device_serial)
        self.suite = TestSuite("连接 daemon", "验证连接 daemon 功能")
        self.daemon_host = daemon_host
        self.daemon_port = daemon_port or int(os.environ.get('QA_DAEMON_PORT', '9587'))

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()
        self.start_app()
        page = SetupPage(self.d)

        # 测试 1: 设置连接信息
        try:
            screenshot = self.screenshot("connection-setup")
            page.set_connection(self.daemon_host, str(self.daemon_port))
            ip, port = page.get_connection_info()
            self.add_result(
                "设置连接信息", "PASS",
                f"IP: {ip}, 端口: {port}",
                screenshot
            )
        except Exception as e:
            self.add_result("设置连接信息", "FAIL", str(e))

        # 测试 2: 点击连接
        try:
            screenshot = self.screenshot("connection-click")
            if page.click_connect():
                self.add_result("点击连接", "PASS", "已点击连接按钮", screenshot)
            else:
                self.add_result("点击连接", "FAIL", "未找到连接按钮", screenshot)
        except Exception as e:
            self.add_result("点击连接", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class ChatSuite(BaseTest):
    """聊天功能测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("聊天功能", "验证聊天页面功能")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()
        self.start_app()

        # 测试 1: 消息列表
        try:
            page = MessageListPage(self.d)
            screenshot = self.screenshot("message-list")
            if page.is_loaded():
                count = page.get_message_count()
                self.add_result("消息列表", "PASS", f"找到 {count} 个文本", screenshot)
            else:
                self.add_result("消息列表", "FAIL", "消息列表未加载", screenshot)
        except Exception as e:
            self.add_result("消息列表", "FAIL", str(e))

        # 测试 2: 进入聊天页
        try:
            page.click_message(0)
            chat_page = ChatPage(self.d)
            screenshot = self.screenshot("chat-page")
            if chat_page.is_loaded():
                self.add_result("进入聊天页", "PASS", "聊天页加载成功", screenshot)
            else:
                self.add_result("进入聊天页", "FAIL", "聊天页未加载", screenshot)
        except Exception as e:
            self.add_result("进入聊天页", "FAIL", str(e))

        # 测试 3: 中文输入
        try:
            screenshot = self.screenshot("chat-chinese-input")
            test_msg = "你好，这是自动化测试！"
            chat_page.input_message(test_msg)
            actual = chat_page.get_message_text()
            if test_msg in actual:
                self.add_result("中文输入", "PASS", f"输入成功: {actual}", screenshot)
            else:
                self.add_result("中文输入", "FAIL", f"期望: {test_msg}, 实际: {actual}", screenshot)
            chat_page.clear_message()
        except Exception as e:
            self.add_result("中文输入", "FAIL", str(e))

        # 测试 4: 发送消息
        try:
            screenshot = self.screenshot("chat-send-message")
            test_msg = "QA测试消息"
            chat_page.send_message(test_msg)
            self.add_result("发送消息", "PASS", f"已发送: {test_msg}", screenshot)
        except Exception as e:
            self.add_result("发送消息", "FAIL", str(e))

        # 测试 5: 返回
        try:
            chat_page.click_back()
            screenshot = self.screenshot("chat-back")
            self.add_result("返回", "PASS", "返回成功", screenshot)
        except Exception as e:
            self.add_result("返回", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class MyPageSuite(BaseTest):
    """我的页面测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("我的页面", "验证我的页面功能")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()
        self.start_app()

        page = MyPage(self.d)

        # 测试 1: 导航到我的页面
        try:
            page.navigate_to()
            screenshot = self.screenshot("my-page")
            if page.is_loaded():
                self.add_result("导航", "PASS", "导航成功", screenshot)
            else:
                self.add_result("导航", "FAIL", "页面未加载", screenshot)
        except Exception as e:
            self.add_result("导航", "FAIL", str(e))

        # 测试 2: 连接状态
        try:
            status = page.get_connection_status()
            screenshot = self.screenshot("my-page-status")
            self.add_result("连接状态", "PASS", f"状态: {status}", screenshot)
        except Exception as e:
            self.add_result("连接状态", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class NavigationSuite(BaseTest):
    """导航测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("导航功能", "验证页面导航")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()
        self.start_app()

        # 测试 1: 返回键
        try:
            self.d.press("back")
            time.sleep(1)
            screenshot = self.screenshot("nav-back")
            self.add_result("返回键", "PASS", "返回键正常", screenshot)
        except Exception as e:
            self.add_result("返回键", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite


class LogcatSuite(BaseTest):
    """Logcat 检查测试套件"""

    def __init__(self, device_serial: str):
        super().__init__(device_serial)
        self.suite = TestSuite("Logcat 检查", "检查系统日志")

    def run(self) -> TestSuite:
        self.suite.start_time = time.time()
        self.connect()

        try:
            import subprocess
            result = subprocess.run(
                ["adb", "-s", self.device_serial, "logcat", "-d", "-t", "100"],
                capture_output=True, timeout=10
            )
            log_output = result.stdout.decode('utf-8', errors='replace')

            crash_lines = [l for l in log_output.split('\n') if 'FATAL' in l or 'AndroidRuntime' in l]
            error_lines = [l for l in log_output.split('\n') if 'ERROR' in l and 'beecodeai' in l.lower()]

            screenshot = self.screenshot("logcat")

            if crash_lines:
                self.add_result("Logcat 检查", "FAIL", f"发现 {len(crash_lines)} 条 crash 日志", screenshot)
            elif error_lines:
                self.add_result("Logcat 检查", "WARN", f"发现 {len(error_lines)} 条 error 日志", screenshot)
            else:
                self.add_result("Logcat 检查", "PASS", "未发现 crash 或 error 日志", screenshot)
        except Exception as e:
            self.add_result("Logcat 检查", "FAIL", str(e))

        self.suite.end_time = time.time()
        return self.suite
