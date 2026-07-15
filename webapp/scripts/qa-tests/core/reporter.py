"""
测试报告生成器
"""

import json
from pathlib import Path
from datetime import datetime
from typing import List

from .base import TestSuite

# 项目根目录
PROJECT_DIR = Path(__file__).parent.parent.parent.parent
REPORT_DIR = PROJECT_DIR / "tmp" / "test-reports"


class TestReporter:
    """测试报告生成器"""

    def __init__(self):
        self.suites: List[TestSuite] = []
        self.start_time = datetime.now()
        REPORT_DIR.mkdir(parents=True, exist_ok=True)

    def add_suite(self, suite: TestSuite):
        self.suites.append(suite)

    @property
    def total_passed(self) -> int:
        return sum(s.passed for s in self.suites)

    @property
    def total_failed(self) -> int:
        return sum(s.failed for s in self.suites)

    @property
    def total_skipped(self) -> int:
        return sum(s.skipped for s in self.suites)

    @property
    def total_tests(self) -> int:
        return sum(s.total for s in self.suites)

    @property
    def duration(self) -> float:
        return (datetime.now() - self.start_time).total_seconds()

    def generate_markdown(self) -> str:
        """生成 Markdown 格式报告"""
        report = f"""# beecodeai QA 测试报告

**测试时间**: {self.start_time.strftime('%Y-%m-%d %H:%M:%S')}
**测试耗时**: {self.duration:.1f} 秒
**测试结果**: {self.total_passed}/{self.total_tests} 通过, {self.total_failed} 失败, {self.total_skipped} 跳过

## 测试套件汇总

| 套件 | 通过 | 失败 | 跳过 | 耗时 |
|------|------|------|------|------|
"""
        for suite in self.suites:
            report += f"| {suite.name} | {suite.passed} | {suite.failed} | {suite.skipped} | {suite.duration:.1f}s |\n"

        report += "\n## 详细结果\n"

        for suite in self.suites:
            report += f"\n### {suite.name}\n"
            if suite.description:
                report += f"{suite.description}\n\n"

            report += "| 测试项 | 状态 | 说明 |\n|--------|------|------|\n"
            for result in suite.results:
                icon = "✅" if result.status == "PASS" else "❌" if result.status == "FAIL" else "⏭"
                report += f"| {result.name} | {icon} {result.status} | {result.message} |\n"

        return report

    def generate_json(self) -> dict:
        """生成 JSON 格式报告"""
        return {
            "start_time": self.start_time.isoformat(),
            "duration": self.duration,
            "summary": {
                "passed": self.total_passed,
                "failed": self.total_failed,
                "skipped": self.total_skipped,
                "total": self.total_tests
            },
            "suites": [s.to_dict() for s in self.suites]
        }

    def save(self, prefix: str = "qa-report") -> tuple:
        """保存报告"""
        timestamp = datetime.now().strftime('%Y%m%d-%H%M%S')

        # 保存 Markdown
        md_file = REPORT_DIR / f"{prefix}-{timestamp}.md"
        md_file.write_text(self.generate_markdown(), encoding='utf-8')

        # 保存 JSON
        json_file = REPORT_DIR / f"{prefix}-{timestamp}.json"
        json_file.write_text(json.dumps(self.generate_json(), indent=2, ensure_ascii=False), encoding='utf-8')

        return md_file, json_file

    def print_summary(self):
        """打印测试摘要"""
        print("\n" + "=" * 60)
        print("测试结果摘要")
        print("=" * 60)
        print(f"总耗时: {self.duration:.1f} 秒")
        print(f"通过: {self.total_passed}/{self.total_tests}")
        print(f"失败: {self.total_failed}")
        print(f"跳过: {self.total_skipped}")
        print("=" * 60)
