"""
页面对象基类 - 封装页面元素和操作
"""

import uiautomator2 as u2
import time
from typing import Optional, List


class BasePage:
    """页面对象基类"""

    def __init__(self, device: u2.Device):
        self.d = device

    @property
    def screen_width(self) -> int:
        return self.d.info['displayWidth']

    @property
    def screen_height(self) -> int:
        return self.d.info['displayHeight']

    def find_edit_text(self, index: int = 0) -> Optional[u2.UiObject]:
        """查找 EditText"""
        edits = self.d(className="android.widget.EditText")
        if index < edits.count:
            return edits[index]
        return None

    def find_all_edit_texts(self) -> List[u2.UiObject]:
        """查找所有 EditText"""
        edits = self.d(className="android.widget.EditText")
        return [edits[i] for i in range(edits.count)]

    def find_button(self, text: str = None, description: str = None) -> Optional[u2.UiObject]:
        """查找按钮"""
        if text:
            btn = self.d(text=text)
        elif description:
            btn = self.d(description=description)
        else:
            return None
        return btn if btn.exists else None

    def find_text(self, text: str) -> Optional[u2.UiObject]:
        """查找文本"""
        elem = self.d(text=text)
        return elem if elem.exists else None

    def find_text_containing(self, text: str) -> Optional[u2.UiObject]:
        """查找包含指定文本的元素"""
        elem = self.d(textContains=text)
        return elem if elem.exists else None

    def input_text(self, index: int, text: str) -> bool:
        """在指定输入框输入文本"""
        edit = self.find_edit_text(index)
        if edit:
            edit.click()
            time.sleep(0.3)
            edit.set_text(text)
            return True
        return False

    def clear_input(self, index: int) -> bool:
        """清空指定输入框"""
        edit = self.find_edit_text(index)
        if edit:
            edit.click()
            time.sleep(0.3)
            edit.clear_text()
            return True
        return False

    def get_input_text(self, index: int) -> str:
        """获取指定输入框的值"""
        edit = self.find_edit_text(index)
        if edit:
            return edit.get_text()
        return ""

    def tap(self, x: int, y: int):
        """点击坐标"""
        self.d.click(x, y)
        time.sleep(0.3)

    def swipe_up(self, duration: float = 0.5):
        """上滑"""
        self.d.swipe(
            self.screen_width // 2,
            self.screen_height * 3 // 4,
            self.screen_width // 2,
            self.screen_height // 4,
            duration=duration
        )
        time.sleep(0.5)

    def swipe_down(self, duration: float = 0.5):
        """下滑"""
        self.d.swipe(
            self.screen_width // 2,
            self.screen_height // 4,
            self.screen_width // 2,
            self.screen_height * 3 // 4,
            duration=duration
        )
        time.sleep(0.5)

    def press_back(self):
        """按返回键"""
        self.d.press("back")
        time.sleep(0.5)

    def press_enter(self):
        """按回车键"""
        self.d.press("enter")
        time.sleep(0.3)

    def wait(self, seconds: float = 1.0):
        """等待"""
        time.sleep(seconds)

    def screenshot(self, name: str) -> str:
        """截图"""
        from ..core.base import SCREENSHOT_DIR
        path = SCREENSHOT_DIR / f"{name}.png"
        self.d.screenshot(str(path))
        return str(path)
