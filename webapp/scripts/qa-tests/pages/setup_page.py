"""
连接页面 (Setup Page) - 页面对象
"""

import time
from typing import Optional, Tuple

from .base_page import BasePage


class SetupPage(BasePage):
    """连接页面"""

    # 页面元素
    IP_INPUT_INDEX = 0
    PORT_INPUT_INDEX = 1

    def __init__(self, device):
        super().__init__(device)
        self.name = "连接页面"

    def is_loaded(self) -> bool:
        """检查页面是否加载完成"""
        edits = self.find_all_edit_texts()
        return len(edits) >= 2

    def get_ip(self) -> str:
        """获取 IP 地址"""
        return self.get_input_text(self.IP_INPUT_INDEX)

    def get_port(self) -> str:
        """获取端口号"""
        return self.get_input_text(self.PORT_INPUT_INDEX)

    def set_ip(self, ip: str) -> bool:
        """设置 IP 地址"""
        return self.input_text(self.IP_INPUT_INDEX, ip)

    def set_port(self, port: str) -> bool:
        """设置端口号"""
        return self.input_text(self.PORT_INPUT_INDEX, port)

    def set_connection(self, ip: str, port: str) -> bool:
        """设置连接信息"""
        if not self.set_ip(ip):
            return False
        if not self.set_port(port):
            return False
        return True

    def get_connection_info(self) -> Tuple[str, str]:
        """获取连接信息"""
        return self.get_ip(), self.get_port()

    def click_connect(self) -> bool:
        """点击连接按钮"""
        btn = self.find_button(text="连接")
        if btn:
            btn.click()
            time.sleep(2)
            return True
        return False

    def has_connect_button(self) -> bool:
        """是否有连接按钮"""
        return self.find_button(text="连接") is not None

    def get_element_count(self) -> dict:
        """获取页面元素数量"""
        edits = self.find_all_edit_texts()
        texts = self.d(className="android.widget.TextView")
        buttons = self.d(className="android.widget.Button")
        return {
            "edits": len(edits),
            "texts": texts.count,
            "buttons": buttons.count
        }
