"""
我的页面 (My Page) - 页面对象
"""

import time
from typing import Optional, Dict

from .base_page import BasePage


class MyPage(BasePage):
    """我的页面"""

    def __init__(self, device):
        super().__init__(device)
        self.name = "我的页面"

    def navigate_to(self) -> bool:
        """导航到我的页面"""
        # 查找"我的" Tab
        my_tab = self.find_text("我的")
        if my_tab:
            my_tab.click()
            time.sleep(2)
            return True
        return False

    def is_loaded(self) -> bool:
        """检查页面是否加载完成"""
        # 我的页面通常有用户信息
        texts = self.d(className="android.widget.TextView")
        return texts.count > 0

    def get_connection_status(self) -> str:
        """获取连接状态"""
        connected = self.find_text("已连接")
        if connected:
            return "已连接"

        disconnected = self.find_text("未连接")
        if disconnected:
            return "未连接"

        return "未知"

    def is_connected(self) -> bool:
        """是否已连接"""
        return self.get_connection_status() == "已连接"

    def get_user_info(self) -> Dict[str, str]:
        """获取用户信息"""
        info = {}
        # 查找常见的用户信息字段
        fields = ["Agent", "项目", "模型"]
        for field in fields:
            elem = self.d(textContains=field)
            if elem.exists:
                info[field] = elem.info.get('text', '')
        return info

    def click_agent_list(self) -> bool:
        """点击 Agent 列表"""
        agent = self.find_text_containing("Agent")
        if agent:
            agent.click()
            time.sleep(2)
            return True
        return False

    def click_settings(self) -> bool:
        """点击设置"""
        settings = self.find_text("设置")
        if settings:
            settings.click()
            time.sleep(2)
            return True
        return False
