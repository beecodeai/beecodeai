# UIAutomator2 QA 测试框架

基于 uiautomator2 (Python) 的 Android APP 原生层测试，只处理解锁屏幕、启动 APK、权限弹窗和导航等能力。Server URL 配置与 WebView 核心路径由 Playwright Android 脚本验证。

Playwright `_android` 负责 WebView 内容交互，uiautomator2 负责原生层。具体见 `../playwright-android/README.md`。

## 安装

需要 Python 3 与 `uiautomator2`：

```bash
pip install uiautomator2
```

## 运行

```bash
# 加载环境变量（source 凭证提供的 env 文件）
set -a; source <凭证提供的 env 文件路径>; set +a

# 运行所有测试
python -m scripts.qa-tests.runner --device $QA_DEVICE_SERIAL_1

# 运行指定套件
python -m scripts.qa-tests.runner --device $QA_DEVICE_SERIAL_1 --suites app-launch navigation

# 列出可用套件
python -m scripts.qa-tests.runner --list
```

## 文件结构

```
qa-tests/
├── runner.py          # 测试运行器
├── core/
│   ├── base.py        # BaseTest / TestSuite / TestResult
│   ├── reporter.py    # 测试报告生成
│   └── suites.py      # 测试套件定义
├── pages/
│   ├── base_page.py   # 页面操作基类
│   ├── chat_page.py   # 聊天页面
│   └── ...
└── utils/
```

## 核心 API

```python
import uiautomator2 as u2

d = u2.connect(serial)      # 连接设备
d.screen_on()               # 唤醒
d.unlock()                  # 解锁
d.app_start(package)        # 启动 APP
d(text="安装").click()       # 点击文字
d.swipe(x1, y1, x2, y2)     # 滑动
d.screenshot(path)          # 截图
d.press("back")             # 按返回键
```
