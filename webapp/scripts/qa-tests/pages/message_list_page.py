"""
消息列表页面 (Message List Page) - 页面对象
"""

import time
from typing import Optional, List

from .base_page import BasePage


class MessageListPage(BasePage):
    """消息列表页面"""

    def __init__(self, device):
        super().__init__(device)
        self.name = "消息列表页面"

    def is_loaded(self) -> bool:
        """检查页面是否加载完成"""
        texts = self.d(className="android.widget.TextView")
        return texts.count > 0

    def get_message_count(self) -> int:
        """获取消息数量"""
        texts = self.d(className="android.widget.TextView")
        return texts.count

    def get_first_message_text(self) -> str:
        """获取第一条消息的文本"""
        texts = self.d(className="android.widget.TextView")
        if texts.count > 0:
            return texts[0].info.get('text', '')
        return ""

    def click_message(self, index: int = 0) -> bool:
        """点击消息条目"""
        texts = self.d(className="android.widget.TextView")
        if index < texts.count:
            texts[index].click()
            time.sleep(2)
            return True
        return False

    def click_message_by_text(self, text: str) -> bool:
        """通过文本点击消息"""
        item = self.d(text=text)
        if item.exists:
            item.click()
            time.sleep(2)
            return True
        return False

    def has_list(self) -> bool:
        """是否有列表"""
        # 查找 RecyclerView 或 ListView
        lists = self.d(className="androidx.recyclerview.widget.RecyclerView")
        if lists.exists:
            return True
        lists = self.d(className="android.widget.ListView")
        return lists.exists

    def scroll_down(self):
        """向下滚动"""
        self.swipe_up()

    def scroll_up(self):
        """向上滚动"""
        self.swipe_down()
