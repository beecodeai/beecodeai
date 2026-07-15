"""
聊天页面 (Chat Page) - 页面对象
"""

import time
from typing import Optional, List

from .base_page import BasePage


class ChatPage(BasePage):
    """聊天页面"""

    def __init__(self, device):
        super().__init__(device)
        self.name = "聊天页面"

    def is_loaded(self) -> bool:
        """检查页面是否加载完成"""
        # 聊天页通常有输入框
        edits = self.find_all_edit_texts()
        return len(edits) > 0

    def find_chat_input(self) -> Optional[int]:
        """查找聊天输入框的索引"""
        edits = self.find_all_edit_texts()
        for i, edit in enumerate(edits):
            bounds = edit.info.get('bounds', {})
            # 聊天输入框通常在屏幕底部
            if bounds.get('top', 0) > self.screen_height * 0.6:
                return i
        # 如果没找到底部的，返回第一个
        return 0 if edits else None

    def input_message(self, message: str) -> bool:
        """输入消息"""
        index = self.find_chat_input()
        if index is not None:
            return self.input_text(index, message)
        return False

    def clear_message(self) -> bool:
        """清空消息输入框"""
        index = self.find_chat_input()
        if index is not None:
            return self.clear_input(index)
        return False

    def get_message_text(self) -> str:
        """获取消息输入框的值"""
        index = self.find_chat_input()
        if index is not None:
            return self.get_input_text(index)
        return ""

    def send_message(self, message: str = None) -> bool:
        """发送消息"""
        if message:
            if not self.input_message(message):
                return False

        # 尝试点击发送按钮
        send_btn = self.find_button(description="发送")
        if not send_btn:
            send_btn = self.find_button(text="发送")

        if send_btn:
            send_btn.click()
            time.sleep(2)
            return True

        # 如果没有发送按钮，按回车
        self.press_enter()
        time.sleep(2)
        return True

    def has_send_button(self) -> bool:
        """是否有发送按钮"""
        return (self.find_button(description="发送") is not None or
                self.find_button(text="发送") is not None)

    def get_messages(self) -> List[str]:
        """获取页面上的消息文本"""
        texts = self.d(className="android.widget.TextView")
        messages = []
        for i in range(texts.count):
            text = texts[i].info.get('text', '')
            if text:
                messages.append(text)
        return messages

    def click_back(self) -> bool:
        """点击返回按钮"""
        back_btn = self.find_button(description="返回")
        if not back_btn:
            back_btn = self.find_button(description="Back")
        if back_btn:
            back_btn.click()
            time.sleep(1)
            return True
        # 使用系统返回键
        self.press_back()
        return True
