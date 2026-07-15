"""
测试基础类 - 所有测试用例的基类
"""

import uiautomator2 as u2
import time
import os
from pathlib import Path
from datetime import datetime
from typing import Optional, List, Dict, Any

# 项目根目录
PROJECT_DIR = Path(__file__).parent.parent.parent.parent
SCREENSHOT_DIR = PROJECT_DIR / "tmp" / "screenshots-qa"
REPORT_DIR = PROJECT_DIR / "tmp" / "test-reports"


class TestResult:
    """单个测试结果"""

    def __init__(self, name: str, status: str, message: str = "", screenshot: str = ""):
        self.name = name
        self.status = status  # PASS, FAIL, SKIP, WARN
        self.message = message
        self.screenshot = screenshot
        self.timestamp = datetime.now()

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "status": self.status,
            "message": self.message,
            "screenshot": self.screenshot,
            "timestamp": self.timestamp.isoformat()
        }


class TestSuite:
    """测试套件 - 收集一组相关测试的结果"""

    def __init__(self, name: str, description: str = ""):
        self.name = name
        self.description = description
        self.results: List[TestResult] = []
        self.start_time: Optional[datetime] = None
        self.end_time: Optional[datetime] = None

    def add_result(self, result: TestResult):
        self.results.append(result)

    @property
    def passed(self) -> int:
        return sum(1 for r in self.results if r.status == "PASS")

    @property
    def failed(self) -> int:
        return sum(1 for r in self.results if r.status == "FAIL")

    @property
    def skipped(self) -> int:
        return sum(1 for r in self.results if r.status == "SKIP")

    @property
    def total(self) -> int:
        return len(self.results)

    @property
    def duration(self) -> float:
        if self.start_time and self.end_time:
            # 支持 float (time.time()) 和 datetime 对象
            diff = self.end_time - self.start_time
            if hasattr(diff, 'total_seconds'):
                return diff.total_seconds()
            return float(diff)
        return 0.0

    def to_dict(self) -> Dict[str, Any]:
        return {
            "name": self.name,
            "description": self.description,
            "passed": self.passed,
            "failed": self.failed,
            "skipped": self.skipped,
            "total": self.total,
            "duration": self.duration,
            "results": [r.to_dict() for r in self.results]
        }


class BaseTest:
    """测试基类"""

    def __init__(self, device_serial: str):
        self.device_serial = device_serial
        self.d: Optional[u2.Device] = None
        self.suite: Optional[TestSuite] = None
        SCREENSHOT_DIR.mkdir(parents=True, exist_ok=True)

    def setup(self):
        """测试前置 setup"""
        pass

    def teardown(self):
        """测试后置 teardown"""
        pass

    def connect(self) -> bool:
        """连接设备"""
        try:
            self.d = u2.connect(self.device_serial)
            info = self.d.info
            print(f"  设备: {info.get('productName', 'unknown')}")
            print(f"  分辨率: {info['displayWidth']}x{info['displayHeight']}")
            return True
        except Exception as e:
            print(f"  连接失败: {e}")
            return False

    def screenshot(self, name: str) -> str:
        """截图"""
        path = SCREENSHOT_DIR / f"{name}.png"
        self.d.screenshot(str(path))
        return str(path)

    def add_result(self, name: str, status: str, message: str = "", screenshot: str = ""):
        """添加测试结果"""
        result = TestResult(name, status, message, screenshot)
        self.suite.add_result(result)
        icon = "✓" if status == "PASS" else "✗" if status == "FAIL" else "⚠"
        print(f"  {icon} {name}: {status} - {message}")

    def wait_for_app(self, package: str = "com.beecodeai.app", timeout: int = 10) -> bool:
        """等待 APP 加载"""
        start = time.time()
        while time.time() - start < timeout:
            current = self.d.info.get('currentPackageName', '')
            if package in current:
                return True
            time.sleep(0.5)
        return False

    def start_app(self, package: str = "com.beecodeai.app") -> bool:
        """启动 APP"""
        self.d.app_start(package)
        time.sleep(3)
        return self.wait_for_app(package)

    def run(self) -> TestSuite:
        """运行测试"""
        raise NotImplementedError

    def __repr__(self):
        return f"<{self.__class__.__name__} device={self.device_serial}>"
